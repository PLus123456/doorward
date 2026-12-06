import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ns, resourceUri } from '../amt/soap.mjs';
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
  const directory = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'amt-read-'));
  const config = parseConfig({
    mode: 'demo', allowHttp: true, port: 0, devicePollIntervalMs: 3_600_000,
    dataDir: join(directory, 'data'), keyFile: join(directory, 'key'),
    localFake: { host: '192.0.2.10', wsmanSocket: join(directory, 'w.sock'), redirectionSocket: join(directory, 'r.sock') },
    allowedTargets: [{ address: '192.0.2.10', ports: [16992] }],
  });
  const started = deferred();
  const upstreamClosed = deferred();
  const chassis = resourceUri('CIM_Chassis');
  let waitForClient = true;
  let app;
  const fake = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    if (!Buffer.concat(parts).includes(chassis)) return res.writeHead(404).end();
    if (waitForClient) {
      res.once('close', upstreamClosed.resolve);
      started.resolve();
      return;
    }
    res.end(`<s:Envelope xmlns:s="${ns.soap}"><s:Body><c:CIM_Chassis xmlns:c="${chassis}"><c:Model>测试工作站</c:Model></c:CIM_Chassis></s:Body></s:Envelope>`);
  });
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
  const account = { username: 'readadmin', password: randomBytes(24).toString('hex') };
  const user = await createFirstAdmin(app.runtime, account);
  const row = app.runtime.devices.create({
    name: '测试设备', host: '192.0.2.10', amtUser: 'fakeamt', amtPassword: randomBytes(24).toString('hex'),
  }, user);
  const login = await fetch(`${app.origin}/api/auth/login`, {
    method: 'POST', headers: { origin: app.origin, 'content-type': 'application/json' }, body: JSON.stringify(account),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.getSetCookie().map(entry => entry.split(';', 1)[0]).join('; ');
  await login.json();
  const hardware = `${app.origin}/api/devices/${row.id}/hardware`;

  const caller = new AbortController();
  const cancelled = assert.rejects(fetch(hardware, { headers: { cookie }, signal: caller.signal }), { name: 'AbortError' });
  await started.promise;
  caller.abort();
  await cancelled;
  await upstreamClosed.promise;

  waitForClient = false;
  const response = await fetch(hardware, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).platform, [{ label: '型号', value: '测试工作站' }]);
});
