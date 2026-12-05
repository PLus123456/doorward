import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseConfig } from '../config.mjs';
import { createFirstAdmin } from '../identity.mjs';
import { startServer } from '../service.mjs';
import { initKey } from '../store.mjs';
import { startFakeAmt } from '../../tools/fake-amt.mjs';

function password() {
  return randomBytes(24).toString('base64url');
}

function api(origin, forbiddenValues) {
  const jar = new Map();
  let csrf;
  return async function call(method, path, body) {
    const headers = { origin, cookie: Array.from(jar, ([key, value]) => `${key}=${value}`).join('; ') };
    if (csrf) headers['x-csrf-token'] = csrf;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(origin + path, { method, headers, body: JSON.stringify(body) });
    for (const entry of response.headers.getSetCookie()) {
      const pair = entry.split(';')[0];
      const separator = pair.indexOf('=');
      jar.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    const text = await response.text();
    for (const secret of forbiddenValues) assert.ok(!text.includes(secret), '设备凭据出现在响应内');
    const data = text ? JSON.parse(text) : null;
    if (path === '/api/session' && response.ok) csrf = data.csrfToken;
    return { status: response.status, data };
  };
}

async function fixture(t) {
  const dir = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'amt-devices-'));
  let app;
  let fake;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      try {
        await fake?.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  const host = '192.0.2.10';
  const username = 'fakeamt';
  const amtPassword = password();
  const wrongPassword = password();
  const dataDir = join(dir, 'data');
  const config = parseConfig({
    mode: 'demo', port: 0, allowHttp: true, devicePollIntervalMs: 1_000,
    dataDir, keyFile: join(dir, 'key'),
    localFake: { host, wsmanSocket: join(dir, 'w.sock'), redirectionSocket: join(dir, 'r.sock') },
    allowedTargets: [{ address: host, ports: [16992, 16994] }],
  });
  initKey(config);
  fake = await startFakeAmt({
    socketPath: config.localFake.wsmanSocket, username, password: amtPassword, offSoftStaysOn: true,
  });
  app = await startServer(config);
  // 账户的两步验证另有测试。这组验证三种角色经过真实会话执行设备操作。
  app.runtime.store.update(state => { state.settings.requireTotp = false; });
  const account = { username: 'administrator', displayName: '设备管理员', password: password() };
  const user = await createFirstAdmin(app.runtime, account);
  const makeApi = () => api(app.origin, [amtPassword, wrongPassword]);
  const admin = makeApi();
  assert.equal((await admin('POST', '/api/auth/login', account)).status, 200);
  assert.equal((await admin('GET', '/api/session')).status, 200);
  async function addRole(role) {
    const account = { username: role + 'account', displayName: role, role };
    const created = await admin('POST', '/api/users', account);
    assert.equal(created.status, 201);
    const { tempPassword } = created.data;
    const call = makeApi();
    assert.equal((await call('POST', '/api/auth/login', { username: account.username, password: tempPassword })).status, 200);
    assert.equal((await call('GET', '/api/session')).status, 200);
    assert.equal((await call('POST', '/api/account/password', { current: tempPassword, next: password() })).status, 204);
    assert.equal((await call('GET', '/api/session')).status, 200);
    return call;
  }
  return { app, fake, admin, addRole, makeApi, user, host, username, amtPassword, wrongPassword, dataDir };
}

async function waitForPower(apiCall, state) {
  const deadline = Date.now() + 6_000;
  do {
    const list = await apiCall('GET', '/api/devices');
    assert.equal(list.status, 200);
    const row = list.data[0];
    if (row.reachable && row.power.state === state) return row;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(`缓存没有更新为电源状态 ${state}`);
}

test('真实设备接口经过认证、保险箱、目标复核和假 AMT，权限及状态按契约返回', async t => {
  const { app, fake, admin, addRole, makeApi, user, host, username, amtPassword, wrongPassword, dataDir } = await fixture(t);
  const { active, audit, devices, store } = app.runtime;
  const input = { name: '演示设备', host, amtUser: username, amtPassword };
  assert.equal((await makeApi()('GET', '/api/devices')).status, 401);
  const invalid = await admin('POST', '/api/devices', { ...input, amtPassword: undefined, host: 'host.invalid' });
  assert.equal(invalid.status, 422);
  assert.equal(invalid.data.error, 'validation');
  assert.ok(invalid.data.fields.host);
  assert.ok(invalid.data.fields.amtPassword);
  for (const address of ['127.0.0.1', '::ffff:127.0.0.1', '192.0.2.11']) {
    const blocked = await admin('POST', '/api/devices', { ...input, host: address });
    assert.equal(blocked.status, 422);
    assert.equal(blocked.data.error, 'host_not_allowed');
  }

  const created = await admin('POST', '/api/devices', input);
  assert.equal(created.status, 201);
  assert.equal(created.data.hasPassword, true);
  assert.equal(Object.hasOwn(created.data, 'credential'), false);
  assert.equal(created.data.reachable, null);
  assert.equal(created.data.port, 16992);
  const { id } = created.data;
  const path = '/api/devices/' + id;
  const stored = () => store.state.devices.find(device => device.id === id);
  const originalEnvelope = stored().credential;
  assert.ok(typeof originalEnvelope === 'string');
  const secondId = randomUUID();
  assert.throws(() => store.unseal(originalEnvelope, secondId));
  assert.ok(!readFileSync(join(dataDir, 'state.json'), 'utf8').includes(amtPassword));
  store.update(state => { state.devices.push({ ...state.devices[0], id: secondId, name: '复制的保险箱记录' }); });
  const copiedEnvelope = await admin('GET', '/api/devices/' + secondId + '/hardware');
  assert.equal(copiedEnvelope.status, 502);
  assert.equal(copiedEnvelope.data.error, 'amt_auth_failed');
  store.update(state => { state.devices = state.devices.filter(device => device.id !== secondId); });
  assert.equal((await admin('POST', '/api/devices', { ...input, name: '重名地址', host: '::ffff:' + host })).status, 409);
  const outside = await admin('PATCH', path, { host: '192.0.2.11' });
  assert.equal(outside.status, 422);
  assert.equal(outside.data.error, 'host_not_allowed');
  assert.equal(stored().host, host);

  const polled = await waitForPower(admin, 'on');
  assert.ok(polled.power.checkedAt);
  const probe = await admin('POST', path + '/test');
  assert.equal(probe.status, 200);
  assert.equal(probe.data.ok, true);
  assert.equal(probe.data.amtVersion, '12.0.94');
  const detail = await admin('GET', path + '?fresh=1');
  assert.equal(detail.status, 200);
  assert.equal(detail.data.overview.hostname, 'demo-workstation');
  assert.equal(detail.data.overviewError, null);
  assert.ok(detail.data.availablePowerActions.includes('off-hard'));
  assert.ok(!detail.data.availablePowerActions.includes('on'));

  const viewer = await addRole('viewer');
  const operator = await addRole('operator');
  assert.equal((await viewer('GET', path)).status, 200);
  assert.deepEqual((await viewer('GET', path)).data.availablePowerActions, []);
  assert.equal((await viewer('POST', path + '/power', { action: 'off-hard' })).status, 403);
  assert.equal((await operator('POST', '/api/devices', input)).status, 403);
  assert.equal((await operator('PATCH', path, { note: '越权修改' })).status, 403);
  assert.equal((await operator('DELETE', path)).status, 403);
  assert.equal((await operator('POST', path + '/test')).status, 403);

  const hardware = await viewer('GET', path + '/hardware');
  assert.equal(hardware.status, 200);
  assert.ok(hardware.data.platform.length);
  assert.ok(hardware.data.processors.length);
  for (const suffix of ['/events', '/amt-audit']) {
    const page = await viewer('GET', path + suffix + '?page=1&pageSize=1');
    assert.equal(page.status, 200);
    assert.equal(page.data.page, 1);
    assert.equal(page.data.pageSize, 1);
    assert.equal(page.data.items.length, 1);
    assert.ok(page.data.total >= page.data.items.length);
    assert.ok(Number.isFinite(Date.parse(page.data.items[0].time)));
    assert.equal((await viewer('GET', path + suffix + '?page=0')).status, 422);
  }

  assert.equal((await operator('POST', path + '/power', { action: ['off-hard'] })).status, 422);
  const unavailable = await operator('POST', path + '/power', { action: 'on' });
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.data.error, 'not_available');
  assert.deepEqual(await operator('POST', path + '/power', { action: 'off-soft' }), {
    status: 202, data: { accepted: true },
  });
  assert.equal((await operator('GET', path + '?fresh=1')).data.power.state, 'on');
  const originalRecord = audit.record;
  audit.record = record => {
    if (record.type === 'power' && record.details?.phase === 'requested') {
      throw new Error('测试审计的意图写入失败');
    }
    return originalRecord(record);
  };
  try {
    const rejected = await operator('POST', path + '/power', { action: 'off-hard' });
    assert.equal(rejected.status, 503);
    assert.equal((await operator('GET', path + '?fresh=1')).data.power.state, 'on');
  } finally {
    audit.record = originalRecord;
  }
  assert.equal((await operator('POST', path + '/power', { action: 'off-hard' })).status, 202);
  await waitForPower(operator, 'off');
  const off = await operator('GET', path);
  assert.ok(off.data.availablePowerActions.includes('on'));
  assert.ok(!off.data.availablePowerActions.includes('off-hard'));

  let kicked;
  const activeId = randomUUID();
  const since = new Date().toISOString();
  active.add({ id: activeId, kind: 'terminal', user: user.username, deviceId: id, deviceName: input.name,
    since, ip: '127.0.0.1' }, { userId: user.id, close(reason) { kicked = reason; active.remove(activeId); } });
  devices.noteConnection(id, since);
  const inUse = await admin('GET', path);
  assert.equal(inUse.data.activeSessions.length, 1);
  assert.equal(inUse.data.lastConnectedAt, since);
  assert.deepEqual((await operator('GET', path)).data.activeSessions, []);
  assert.equal((await admin('DELETE', path)).status, 409);
  assert.equal((await admin('PATCH', path, { note: '仅改备注' })).status, 200);
  assert.equal(stored().credential === originalEnvelope, true);
  assert.equal(kicked, undefined);

  assert.equal((await admin('PATCH', path, { amtPassword: wrongPassword })).status, 200);
  assert.equal(kicked, 'denied');
  assert.equal((await admin('POST', path + '/test')).data.ok, false);
  assert.deepEqual((await viewer('GET', path + '/hardware')).data.error, 'amt_auth_failed');
  const powerAuth = await operator('POST', path + '/power', { action: 'on' });
  assert.equal(powerAuth.status, 502);
  assert.equal(powerAuth.data.error, 'amt_auth_failed');
  assert.equal((await admin('PATCH', path, { amtPassword })).status, 200);
  assert.ok(stored().credential.split('.')[1] !== originalEnvelope.split('.')[1]);
  assert.equal((await admin('POST', path + '/test')).data.ok, true);

  // 模拟数据库中恢复了已不在配置白名单内的设备，绕过写入接口的校验。
  store.update(state => Object.assign(state.devices[0], { host: '192.0.2.12', connectionRevision: randomUUID() }));
  const denied = await viewer('GET', path + '/hardware');
  assert.equal(denied.status, 422);
  assert.equal(denied.data.error, 'host_not_allowed');
  assert.equal((await admin('POST', path + '/test')).data.ok, false);
  store.update(state => Object.assign(state.devices[0], { host, connectionRevision: randomUUID() }));

  store.update(state => {
    state.sessions.find(session => session.userId === user.id).authenticatedAt = Date.now() - 6 * 60_000;
  });
  const stale = await admin('PATCH', path, { amtPassword: wrongPassword });
  assert.equal(stale.status, 403);
  assert.equal(stale.data.error, 'reauth_required');
  assert.equal((await admin('PATCH', path, { note: '会话仍可编辑备注' })).status, 200);

  const lastGood = (await viewer('GET', path + '?fresh=1')).data;
  await fake.close();
  const disconnected = await viewer('GET', path + '/hardware');
  assert.equal(disconnected.status, 502);
  assert.equal(disconnected.data.error, 'device_unreachable');
  const offline = (await viewer('GET', path + '?fresh=1')).data;
  assert.equal(offline.reachable, false);
  assert.deepEqual(offline.power, lastGood.power);
  assert.equal(offline.overview, null);
  assert.ok(offline.overviewError);

  assert.equal((await admin('DELETE', path)).status, 204);
  assert.equal((await viewer('GET', path)).status, 404);

  const records = (await admin('GET', '/api/audit?deviceId=' + id + '&pageSize=100')).data.items;
  for (const type of ['device.create', 'device.update', 'device.delete', 'power', 'denied']) {
    assert.ok(records.some(entry => entry.type === type), `缺少设备记录 ${type}`);
  }
  const operations = records.filter(entry => entry.type === 'power' && entry.ok && entry.details.action === 'off-hard');
  assert.deepEqual(operations.map(entry => entry.details.phase), ['result', 'requested']);
  assert.equal(operations[0].details.operationId, operations[1].details.operationId);
  assert.ok(records.some(entry => entry.type === 'power' && !entry.ok && entry.details.error === 'amt_auth_failed'));
  for (const file of readdirSync(dataDir).filter(file => file === 'state.json' || file.endsWith('.jsonl'))) {
    const content = readFileSync(join(dataDir, file), 'utf8');
    for (const secret of [amtPassword, wrongPassword]) assert.ok(!content.includes(secret), '设备凭据出现在持久化文件内');
  }
});
