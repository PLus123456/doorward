import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resourceUri, soapDocument } from '../amt/soap.mjs';
import { parseConfig } from '../config.mjs';
import { createDeviceReads } from '../device-reads.mjs';
import { createDeviceStatus } from '../devices-status.mjs';
import { createFirstAdmin } from '../identity.mjs';
import { startServer } from '../service.mjs';
import { initKey } from '../store.mjs';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const device = (id, connectionRevision = 'first') => ({ id, connectionRevision });
const busy = { status: 429, code: 'rate_limited' };

test('相同设备版本和读取类型共用上游，单个调用者离开时保留其他读取', async t => {
  const reads = createDeviceReads();
  const original = deferred();
  const replacement = deferred();
  t.after(async () => {
    original.resolve();
    replacement.resolve();
    await reads.close();
  });
  const row = device('shared');
  const caller = new AbortController();
  let upstream;
  const first = reads.read({ userId: 'first-user', row, kind: 'hardware', signal: caller.signal }, signal => {
    upstream = signal;
    return original.promise;
  });
  const second = reads.read({ userId: 'second-user', row, kind: 'hardware' }, () => assert.fail('重复启动读取'));
  const fresh = reads.read({ userId: 'first-user', row: device(row.id, 'second'), kind: 'hardware' }, () => replacement.promise);
  await assert.rejects(reads.read({ userId: 'third-user', row, kind: 'events' }, () => assert.fail('设备并发超额')), busy);

  caller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(upstream.aborted, false);
  original.resolve('first-version');
  assert.equal(await second, 'first-version');
  replacement.resolve('second-version');
  assert.equal(await fresh, 'second-version');
  assert.equal(await reads.read({ userId: 'third-user', row, kind: 'events' }, () => 'events'), 'events');
});

test('每用户限制共享订阅数，全局限制实际读取数，最后一个离开后等待上游释放', async t => {
  const reads = createDeviceReads();
  const gate = deferred();
  const sharedGate = deferred();
  t.after(async () => {
    gate.resolve();
    sharedGate.resolve();
    await reads.close();
  });
  const shared = { userId: 'shared-user', row: device('shared'), kind: 'overview' };
  const callers = Array.from({ length: 3 }, () => new AbortController());
  let upstream;
  const subscribers = callers.map(({ signal }) => reads.read({ ...shared, signal }, readSignal => {
    assert.equal(upstream, undefined);
    upstream = readSignal;
    return sharedGate.promise;
  }));
  await assert.rejects(reads.read(shared, () => assert.fail('用户并发超额')), busy);

  const requests = Array.from({ length: 7 }, (_, index) => reads.read({
    userId: `user-${index}`, row: device(`device-${index}`), kind: 'audit',
  }, () => gate.promise));
  const extra = { userId: 'extra-user', row: device('extra'), kind: 'events' };
  await assert.rejects(reads.read(extra, () => assert.fail('全局并发超额')), busy);

  const disconnected = subscribers.map(read => assert.rejects(read, { name: 'AbortError' }));
  for (const caller of callers) caller.abort();
  assert.equal(upstream.aborted, true);
  await assert.rejects(reads.read(extra, () => assert.fail('上游尚在收尾')), busy);
  sharedGate.resolve();
  await Promise.all(disconnected);
  assert.equal(await reads.read(extra, () => 'available'), 'available');
  gate.resolve();
  await Promise.all(requests);
});

test('最后一个概览调用者取消后不写入状态缓存，后续正常读取可更新状态', async t => {
  const row = device('status');
  let attempts = 0;
  let upstream;
  const status = createDeviceStatus({
    find: () => row,
    client: { probe(_reference, { signal }) {
      if (++attempts > 1) return { powerState: 'on', powerCapabilities: {}, overview: { model: '测试工作站' } };
      upstream = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    } },
  });
  t.after(() => status.close());
  const caller = new AbortController();
  const pending = status.refresh(row, { signal: caller.signal });
  caller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(upstream.aborted, true);
  assert.equal(status.current(row).reachable, null);
  assert.equal(status.needsOverview(row), true);
  assert.deepEqual((await status.refresh(row)).overview, { model: '测试工作站' });
  assert.equal(status.needsOverview(row), false);
});

test('关闭 HTTP 硬件读取会结束上游 WS-Man 连接', { timeout: 10_000 }, async t => {
  const started = deferred();
  const upstreamClosed = deferred();
  let waitForClient = true;
  const f = await httpReads(t, ({ name, res }) => {
    if (name !== 'CIM_Chassis') return res.writeHead(404).end();
    if (waitForClient) {
      res.once('close', upstreamClosed.resolve);
      started.resolve();
      return;
    }
    return firmwareInstance(res, name, { Model: '测试工作站' });
  });
  const hardware = `${f.path}/hardware`;
  const caller = new AbortController();
  const cancelled = assert.rejects(f.call(hardware, { signal: caller.signal }), { name: 'AbortError' });
  await started.promise;
  caller.abort();
  await cancelled;
  await upstreamClosed.promise;

  waitForClient = false;
  const response = await f.call(hardware);
  assert.equal(response.status, 200);
  assert.deepEqual(response.data.platform, [{ label: '型号', value: '测试工作站' }]);
});

async function httpReads(t, serve) {
  const directory = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'amt-read-'));
  const config = parseConfig({
    mode: 'demo', allowHttp: true, port: 0, devicePollIntervalMs: 3_600_000,
    dataDir: join(directory, 'data'), keyFile: join(directory, 'key'),
    localFake: { host: '192.0.2.10', wsmanSocket: join(directory, 'w.sock'), redirectionSocket: join(directory, 'r.sock') },
    allowedTargets: [{ address: '192.0.2.10', ports: [16992] }],
  });
  const requests = [];
  const fake = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const name = /<w:ResourceURI>([^<]+)</u.exec(body)?.[1].split('/').at(-1);
    const method = /<a:Action>([^<]+)</u.exec(body)?.[1].split('/').at(-1);
    requests.push(`${name}.${method}`);
    await serve({ name, method, res });
  });
  let app;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      fake.closeAllConnections();
      await new Promise(resolve => fake.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  });
  fake.listen(config.localFake.wsmanSocket);
  await once(fake, 'listening');
  initKey(config);
  app = await startServer(config);
  app.runtime.store.update(state => { state.settings.requireTotp = false; });
  const credentials = { username: 'readadmin', password: randomBytes(24).toString('hex') };
  const user = await createFirstAdmin(app.runtime, credentials);
  const row = app.runtime.devices.create({
    name: '测试设备', host: '192.0.2.10', amtUser: 'fakeamt', amtPassword: randomBytes(24).toString('hex'),
  }, user);

  async function login(account) {
    let cookie = '';
    let csrf;
    async function call(path, { method = 'GET', body, signal } = {}) {
      const headers = { origin: app.origin, cookie };
      if (csrf) headers['x-csrf-token'] = csrf;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(app.origin + path, { method, headers, body: JSON.stringify(body), signal });
      if (response.headers.has('set-cookie')) cookie = response.headers.getSetCookie().map(entry => entry.split(';', 1)[0]).join('; ');
      const data = response.status === 204 ? null : await response.json();
      if (path === '/api/session' && response.ok) csrf = data.csrfToken;
      return { status: response.status, data };
    }
    assert.equal((await call('/api/auth/login', { method: 'POST', body: account })).status, 200);
    assert.equal((await call('/api/session')).status, 200);
    return call;
  }
  const call = await login(credentials);
  async function addAdmin() {
    const username = 'secondadmin';
    const { status, data } = await call('/api/users', { method: 'POST', body: { username, displayName: '另一管理员', role: 'admin' } });
    assert.equal(status, 201);
    const second = await login({ username, password: data.tempPassword });
    const next = randomBytes(24).toString('hex');
    assert.equal((await second('/api/account/password', { method: 'POST', body: { current: data.tempPassword, next } })).status, 204);
    assert.equal((await second('/api/session')).data.user.mustChangePassword, false);
    return { id: data.user.id, call: second };
  }
  return { app, call, addAdmin, requests, user, path: `/api/devices/${row.id}` };
}

function firmwareInstance(res, name, properties, resource = name) {
  const fields = Object.entries(properties).map(([key, value]) => `<c:${key}>${value}</c:${key}>`).join('');
  res.end(soapDocument('', `<c:${name} xmlns:c="${resourceUri(resource)}">${fields}</c:${name}>`));
}

test('退出会话会立即结束最后一个固件读取订阅且停止枚举', { timeout: 10_000 }, async t => {
  const started = deferred();
  const closed = deferred();
  const f = await httpReads(t, ({ name, method, res }) => {
    if (name === 'CIM_Chassis') return firmwareInstance(res, name, { Model: '测试工作站' });
    if (name !== 'CIM_Processor' || method !== 'Enumerate') return res.writeHead(404).end();
    res.once('close', closed.resolve);
    started.resolve();
  });
  const pending = f.call(`${f.path}/hardware`);
  await started.promise;
  assert.deepEqual(f.app.runtime.active.list(), []);
  assert.equal((await f.call('/api/auth/logout', { method: 'POST' })).status, 204);
  const revoked = await pending;
  assert.equal(revoked.status, 401);
  assert.equal(revoked.data.error, 'unauthenticated');
  await closed.promise;
  assert.deepEqual(f.requests.filter(request => request.startsWith('CIM_Processor.')), ['CIM_Processor.Enumerate']);
});

test('管理员降权会取消测试连接，共享探测仍可完成另一个概览', { timeout: 20_000 }, async t => {
  const started = deferred();
  const gate = deferred();
  const joined = deferred();
  const f = await httpReads(t, async ({ name, res }) => {
    const instances = {
      CIM_AssociatedPowerManagementService: { PowerState: 2 },
      AMT_GeneralSettings: { HostName: 'test-workstation' },
      AMT_RedirectionService: { ListenerEnabled: false, EnabledState: 0 },
    };
    if (name === 'AMT_GeneralSettings') {
      started.resolve();
      await gate.promise;
    }
    if (Object.hasOwn(instances, name)) return firmwareInstance(res, name, instances[name]);
    res.writeHead(404).end();
  });
  t.after(() => gate.resolve());
  const tester = await f.addAdmin();
  const handle = f.app.runtime.devices.handle;
  f.app.runtime.devices.handle = ctx => {
    const result = handle(ctx);
    if (ctx.path === f.path && ctx.method === 'GET') joined.resolve();
    return result;
  };
  const deviceTest = tester.call(`${f.path}/test`, { method: 'POST' });
  await started.promise;
  const overview = f.call(`${f.path}?fresh=1`);
  await joined.promise;
  assert.deepEqual(f.app.runtime.active.list(), []);
  assert.equal((await f.call(`/api/users/${tester.id}`, { method: 'PATCH', body: { role: 'viewer' } })).status, 200);
  const revoked = await deviceTest;
  assert.equal(revoked.status, 401);
  assert.equal(revoked.data.error, 'unauthenticated');
  gate.resolve();
  const remaining = await overview;
  assert.equal(remaining.status, 200);
  assert.equal(remaining.data.overview.hostname, 'test-workstation');
  assert.equal(f.requests.filter(request => request === 'AMT_GeneralSettings.Get').length, 1);
});

for (const kind of ['hardware', 'amt-audit']) {
  test(`会话到期后停止 ${kind} 翻页并丢弃尚未交付的结果`, { timeout: 10_000 }, async t => {
    const started = deferred();
    const gate = deferred();
    const f = await httpReads(t, async ({ name, method, res }) => {
      if (name === 'CIM_Chassis') return firmwareInstance(res, name, { Model: '测试工作站' });
      if (name === 'CIM_Processor' && method === 'Enumerate') {
        started.resolve();
        await gate.promise;
        return res.end(soapDocument('', '<n:EnumerateResponse><n:EnumerationContext>processor-page</n:EnumerationContext></n:EnumerateResponse>'));
      }
      if (name === 'CIM_Processor' && method === 'Pull') {
        return res.end(soapDocument('', '<n:PullResponse><n:EndOfSequence/></n:PullResponse>'));
      }
      if (name === 'AMT_AuditLog' && method === 'ReadRecords') {
        started.resolve();
        await gate.promise;
        return firmwareInstance(res, 'ReadRecords_OUTPUT', { ReturnValue: 0, TotalRecordCount: 0, RecordsReturned: 0 }, name);
      }
      res.writeHead(404).end();
    });
    const pending = f.call(`${f.path}/${kind}`);
    await started.promise;
    f.app.runtime.store.update(state => {
      state.sessions.find(session => session.userId === f.user.id).createdAt -= 48 * 60 * 60_000;
    });
    gate.resolve();
    const revoked = await pending;
    assert.equal(revoked.status, 401);
    assert.equal(revoked.data.error, 'unauthenticated');
    const expected = kind === 'hardware' ? 'CIM_Processor.Enumerate' : 'AMT_AuditLog.ReadRecords';
    const resource = expected.split('.')[0];
    assert.deepEqual(f.requests.filter(request => request.startsWith(`${resource}.`)), [expected]);
  });
}
