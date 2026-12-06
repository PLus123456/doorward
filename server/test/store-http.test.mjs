import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from '../application.mjs';
import { parseConfig } from '../config.mjs';
import { ApiError } from '../errors.mjs';
import { createFirstAdmin } from '../identity.mjs';
import { startServer } from '../service.mjs';
import { initKey } from '../store.mjs';

function syntheticPassword() {
  return randomBytes(24).toString('base64url');
}

function client(origin) {
  const cookies = new Map();
  let csrf;
  return async (method, path, body, { signal, raw = false } = {}) => {
    const headers = { origin, cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; ') };
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(origin + path, { method, headers, body: JSON.stringify(body), signal });
    for (const entry of response.headers.getSetCookie()) {
      const [pair] = entry.split(';');
      const separator = pair.indexOf('=');
      cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    if (raw) return response;
    const text = await response.text();
    const contentType = response.headers.get('content-type');
    const data = contentType?.startsWith('application/json') ? JSON.parse(text) : text;
    if (response.ok && path === '/api/session') csrf = data.csrfToken;
    return { status: response.status, data, contentType, disposition: response.headers.get('content-disposition') };
  };
}

test('真实 HTTP 审计按角色隔离，CSV 可取消且保护公式，已知 I/O 故障阻止变更', { timeout: 15_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'amt-audit-http-'));
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const config = parseConfig({
    dataDir: join(directory, 'data'), keyFile: join(directory, 'master.key'), allowHttp: true, port: 0,
  });
  initKey(config);
  app = await launch(config);
  const { store, audit } = app.runtime;
  store.update((state) => { state.settings.requireTotp = false; });
  const account = { username: 'adminaccount', displayName: '测试管理员', password: syntheticPassword() };
  await createFirstAdmin(app.runtime, account);
  const admin = client(app.origin);
  const viewer = client(app.origin);
  assert.equal((await admin('POST', '/api/auth/login', account)).status, 200);
  assert.equal((await admin('GET', '/api/session')).status, 200);
  const username = 'auditviewer';
  const creation = await admin('POST', '/api/users', { username, displayName: '审计读者', role: 'viewer' });
  assert.equal(creation.status, 201);
  const temporary = creation.data.tempPassword;
  assert.equal((await viewer('POST', '/api/auth/login', { username, password: temporary })).status, 200);
  assert.equal((await viewer('GET', '/api/session')).status, 200);
  assert.equal((await viewer('POST', '/api/account/password', { current: temporary, next: syntheticPassword() })).status, 204);
  assert.equal((await viewer('GET', '/api/session')).status, 200);

  const all = await admin('GET', '/api/audit');
  assert.equal(all.status, 200);
  assert.ok(all.data.items.some((row) => row.user === account.username));
  assert.ok(all.data.items.some((row) => row.user === username));
  const own = await viewer('GET', '/api/audit');
  assert.equal(own.status, 200);
  assert.ok(own.data.items.length > 0);
  assert.ok(own.data.items.every((row) => row.user === username));
  assert.equal((await viewer('GET', `/api/audit?user=${account.username}`)).data.total, 0);
  assert.equal((await viewer('GET', '/api/audit/export.csv')).status, 403);
  assert.equal((await client(app.origin)('GET', '/api/audit/export.csv')).status, 401);

  const deviceName = '=2*3,"审计设备"';
  audit.record({ type: 'device.create', user: account.username, ip: '127.0.0.1',
    deviceId: 'sample-device', deviceName, summary: '添加测试设备' });
  const originalCsv = audit.csv;
  let released;
  const closed = new Promise((resolve) => { released = resolve; });
  const observeExport = t.mock.method(audit, 'csv', (params) => {
    const output = originalCsv(params);
    output.once('close', released);
    return output;
  });
  // 让本地 HTTP 响应在发出首块后稳定等待背压，不依赖系统套接字容量。
  app.server.prependOnceListener('request', (_req, res) => {
    const write = res.write.bind(res);
    res.write = (...args) => { write(...args); return false; };
  });
  const download = '/api/audit/export.csv?deviceId=sample-device';
  const controller = new AbortController();
  try {
    const response = await admin('GET', download, undefined, { raw: true, signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.match(Buffer.from(first.value).toString('utf8'), /^id,time,user,/);
    const busy = await admin('GET', '/api/audit/export.csv');
    assert.equal(busy.status, 429);
    assert.equal(busy.data.error, 'rate_limited');
    controller.abort();
    await assert.rejects(reader.read(), { name: 'AbortError' });
    await closed;
  } finally {
    controller.abort();
    observeExport.mock.restore();
  }
  const exported = await admin('GET', download);
  assert.equal(exported.status, 200);
  assert.match(exported.contentType, /^text\/csv\b/);
  assert.equal(exported.disposition, 'attachment; filename="audit.csv"');
  assert.match(exported.data, /"'=2\*3,""审计设备"""/);
  assert.ok(!exported.data.includes(temporary));

  const file = readdirSync(config.dataDir).find((name) => /^audit\.[0-9]{16}\.jsonl$/.test(name));
  const auditPath = join(config.dataDir, file);
  chmodSync(auditPath, 0o400);
  // 分页只查索引，实际追加时发现故障后，所有写入和就绪检查一起闭锁。
  assert.throws(() => audit.record({ type: 'settings.update', user: account.username, ip: '本机', summary: '测试写入' }));
  assert.equal((await admin('GET', '/api/audit')).status, 503);
  const health = await admin('GET','/healthz');
  assert.equal(health.status,503);
  assert.deepEqual(health.data,{ok:false});
  chmodSync(auditPath, 0o600);
  const blockedUser = 'blockedaccount';
  const blocked = await admin('POST', '/api/users', { username: blockedUser, displayName: '断言账户', role: 'viewer' });
  assert.equal(blocked.status, 503);
  assert.ok(store.state.users.every((user) => user.username !== blockedUser));
});

test('设备、设置和用户写入须先落审计意图，结果写失败仍保留已落盘的意图', { timeout: 15_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'amt-intent-http-'));
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const host = '192.0.2.10';
  const dataDir = join(directory, 'data');
  const config = parseConfig({
    mode: 'demo', port: 0, allowHttp: true, dataDir, keyFile: join(directory, 'key'),
    localFake: { host, wsmanSocket: join(directory, 'fake.sock'), redirectionSocket: join(directory, 'redir.sock') },
    allowedTargets: [{ address: host, ports: [16992, 16994] }],
  });
  initKey(config);
  app = await startServer(config);
  const { store, audit } = app.runtime;
  store.update(state => { state.settings.requireTotp = false; });
  const account = { username: 'intentadmin', displayName: '测试管理员', password: syntheticPassword() };
  await createFirstAdmin(app.runtime, account);
  const admin = client(app.origin);
  assert.equal((await admin('POST', '/api/auth/login', account)).status, 200);
  assert.equal((await admin('GET', '/api/session')).status, 200);
  const device = { name: '假设备', host, amtUser: 'fake', amtPassword: syntheticPassword() };
  const user = { username: 'intentviewer', displayName: '测试查看者', role: 'viewer' };
  const operations = [
    ['POST', '/api/devices', device, 'device.create', state => state.devices.length !== 0, 201],
    ['PATCH', '/api/settings', { idleTimeoutMin: 20 }, 'settings.update', state => state.settings.idleTimeoutMin === 20, 200],
    ['POST', '/api/users', user, 'user.create', state => state.users.some(entry => entry.username === user.username), 201],
  ];
  const storedState = () => JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'));
  const originalRecord = audit.record;
  let failPhase = 'requested';
  const observe = t.mock.method(audit, 'record', event => {
    const operation = operations.find(([, , , type]) => type === event.type);
    if (operation) {
      const [, , , type, isApplied] = operation;
      const phase = event.details.phase;
      assert.equal(isApplied(storedState()), phase === 'result', `${type} 的 ${phase} 发生在错误的落盘时点`);
      if (phase === failPhase) throw new ApiError(503, 'internal', '操作记录暂时无法写入。');
    }
    return originalRecord(event);
  });
  try {
    for (const [method, path, body, , isApplied] of operations) {
      assert.equal((await admin(method, path, body)).status, 503);
      assert.equal(isApplied(storedState()), false);
    }
    failPhase = undefined;
    for (const [method, path, body, , isApplied, status] of operations.slice(0, 2)) {
      assert.equal((await admin(method, path, body)).status, status);
      assert.equal(isApplied(storedState()), true);
    }
    failPhase = 'result';
    assert.equal((await admin('POST', '/api/users', user)).status, 503);
    assert.equal(operations[2][4](storedState()), true);
  } finally {
    observe.mock.restore();
  }
  const [savedDevice] = store.state.devices;
  let disconnected;
  const { active } = app.runtime;
  active.add({ id: 'test-stream', deviceId: savedDevice.id }, {
    close(reason) {
      disconnected = reason;
      active.remove('test-stream');
    },
  });
  const originalUpdate = store.update;
  const unconfirmed = t.mock.method(store, 'update', change => {
    const result = originalUpdate(change);
    if (store.state.devices[0].credential !== savedDevice.credential) {
      // 模拟状态已发布、目录最后一次同步返回故障。
      throw Object.assign(new ApiError(503, 'internal', '状态暂时无法确认。'), { installed: true });
    }
    return result;
  });
  const replacedPassword = syntheticPassword();
  try {
    assert.equal((await admin('PATCH', `/api/devices/${savedDevice.id}`, { amtPassword: replacedPassword })).status, 503);
    assert.equal(disconnected, 'denied');
    assert.notEqual(storedState().devices[0].credential, savedDevice.credential);
  } finally {
    unconfirmed.mock.restore();
  }

  const records = (await admin('GET', '/api/audit?type=device.create,device.update,settings.update,user.create&pageSize=100')).data.items;
  for (const type of ['device.create', 'settings.update']) {
    const [result, intent] = records.filter(record => record.type === type);
    assert.equal(result.details.phase, 'result');
    assert.equal(result.details.outcome, 'succeeded');
    assert.equal(intent.details.phase, 'requested');
    assert.equal(intent.details.operationId, result.details.operationId);
  }
  const [pending, ...unexpected] = records.filter(record => record.type === 'user.create' && record.details.username === user.username);
  assert.deepEqual(unexpected, []);
  assert.equal(pending.details.phase, 'requested');
  const [unknown, replacement] = records.filter(record => record.type === 'device.update');
  assert.equal(unknown.details.outcome, 'unknown');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.details.operationId, replacement.details.operationId);
  for (const secret of [device.amtPassword, replacedPassword]) assert.equal(JSON.stringify(records).includes(secret), false);
});
