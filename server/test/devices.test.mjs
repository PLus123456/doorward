import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AmtClient } from '../amt/client.mjs';
import { verifyAudit } from '../audit.mjs';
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

async function fixture(t, fakeOptions = {}) {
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
    socketPath: config.localFake.wsmanSocket, username, password: amtPassword, offSoftStaysOn: true, ...fakeOptions,
  });
  app = await startServer({ ...config });
  // 账户的两步验证另有测试。这组验证三种角色经过真实会话执行设备操作。
  app.runtime.store.update(state => { state.settings.requireTotp = false; });
  const account = { username: 'administrator', displayName: '设备管理员', password: password() };
  const user = await createFirstAdmin(app.runtime, account);
  const makeApi = () => api(app.origin, [amtPassword, wrongPassword]);
  async function signInAdmin() {
    const admin = makeApi();
    assert.equal((await admin('POST', '/api/auth/login', account)).status, 200);
    assert.equal((await admin('GET', '/api/session')).status, 200);
    return admin;
  }
  const admin = await signInAdmin();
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
  return {
    app, fake, admin, addRole, makeApi, user, host, username, amtPassword, wrongPassword, dataDir,
    reauthAdmin: () => admin('POST', '/api/account/reauth', { password: account.password }),
    async restart() {
      await app.close();
      app = await startServer({ ...config });
      return { app, admin: await signInAdmin() };
    },
  };
}

async function waitForDevice(apiCall, accept) {
  const deadline = Date.now() + 6_000;
  do {
    const list = await apiCall('GET', '/api/devices');
    assert.equal(list.status, 200);
    const row = list.data[0];
    if (row && accept(row)) return row;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail('没有读到预期的设备缓存状态');
}

function waitForPower(apiCall, state) {
  return waitForDevice(apiCall, row => row.reachable && row.power.state === state);
}

test('真实设备接口经过认证、保险箱、目标复核和假 AMT，权限及状态按契约返回', async t => {
  const { app, fake, admin, addRole, makeApi, user, host, username, amtPassword, wrongPassword, dataDir, reauthAdmin } =
    await fixture(t);
  const { active, audit, devices, store } = app.runtime;
  const input = { name: '演示设备', host, amtUser: username, amtPassword };
  assert.deepEqual((await admin('GET', '/api/system')).data.allowedTargets, [host + ':16992,16994']);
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

  const ageVerification = () => store.update(state => {
    state.sessions.find(session => session.userId === user.id).authenticatedAt = Date.now() - 6 * 60_000;
  });
  ageVerification();
  const addNeedsVerification = await admin('POST', '/api/devices', input);
  assert.equal(addNeedsVerification.status, 403);
  assert.equal(addNeedsVerification.data.error, 'reauth_required');
  assert.equal((await reauthAdmin()).status, 204);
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

  let mediaMounted = false;
  const mediaId = randomUUID();
  const mediaIp = '192.0.2.28';
  const operatorUser = (await operator('GET', '/api/session')).data.user;
  active.add({ id: mediaId, kind: 'media', user: operatorUser.username, deviceId: id, deviceName: input.name,
    since: new Date().toISOString(), ip: mediaIp }, {
    userId: operatorUser.id, isMediaMounted: () => mediaMounted, close: () => active.remove(mediaId),
  });
  const playing = async caller => (await caller('GET', path)).data;
  assert.equal((await playing(operator)).activeSessions[0].ip, mediaIp);
  assert.equal((await playing(viewer)).activeSessions[0].ip, '');
  assert.equal((await playing(admin)).activeSessions[0].ip, mediaIp);
  assert.deepEqual((await viewer('GET', '/api/active-sessions')).data, []);
  assert.equal((await operator('GET', '/api/active-sessions')).data.length, 1);
  assert.ok(!(await playing(operator)).availablePowerActions.includes('reset-ider-cd'));
  mediaMounted = true;
  assert.ok((await playing(operator)).availablePowerActions.includes('reset-ider-cd'));
  assert.ok(!(await playing(admin)).availablePowerActions.includes('reset-ider-cd'));
  assert.equal((await admin('POST', path + '/power', { action: 'reset-ider-cd' })).status, 409);
  mediaMounted = false;
  assert.equal((await operator('POST', path + '/power', { action: 'reset-ider-cd' })).status, 409);
  mediaMounted = true;
  assert.equal((await operator('POST', path + '/power', { action: 'reset-ider-cd' })).status, 202);
  active.remove(mediaId);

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
  assert.deepEqual((await operator('GET', path)).data.activeSessions, [{ ...inUse.data.activeSessions[0], ip: '' }]);
  assert.deepEqual((await operator('GET', '/api/active-sessions')).data, []);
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

  ageVerification();
  for (const [method, mutationPath, body] of [
    ['PATCH', path, { amtPassword: wrongPassword }],
    ['PATCH', path, { note: '已验证后编辑' }],
    ['DELETE', path],
  ]) {
    const stale = await admin(method, mutationPath, body);
    assert.equal(stale.status, 403);
    assert.equal(stale.data.error, 'reauth_required');
    assert.equal(stale.data.message, '这一步要再验证一次身份。');
  }
  assert.equal((await reauthAdmin()).status, 204);
  assert.equal((await admin('PATCH', path, { note: '已验证后编辑' })).status, 200);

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
  assert.ok(!records.some(entry => entry.type === 'power' && entry.details.error === 'amt_auth_failed'));
  const deviceUpdates = records.filter(entry => entry.type === 'device.update' && entry.details.phase === 'result')
    .flatMap(entry => entry.details.changes);
  assert.ok(deviceUpdates.some(change => change.field === 'note' && change.before === '' && change.after === '仅改备注'));
  assert.deepEqual(deviceUpdates.filter(change => change.field === 'amtPassword'), [
    { field: 'amtPassword', changed: true }, { field: 'amtPassword', changed: true },
  ]);
  for (const file of readdirSync(dataDir).filter(file => file === 'state.json' || file.endsWith('.jsonl'))) {
    const content = readFileSync(join(dataDir, file), 'utf8');
    for (const secret of [amtPassword, wrongPassword]) assert.ok(!content.includes(secret), '设备凭据出现在持久化文件内');
  }
});

test('电源派发前的拒绝保留在认证拒绝记录，实际派发只写一组主链记录', async t => {
  const { app, admin, addRole, host, username, amtPassword } = await fixture(t, { omitClasses: ['AMT_BootSettingData'] });
  const { audit, config, store } = app.runtime;
  const added = await admin('POST', '/api/devices', { name: '测试设备', host, amtUser: username, amtPassword });
  assert.equal(added.status, 201);
  const { id, name } = added.data;
  const path = '/api/devices/' + id;
  await waitForPower(admin, 'on');
  const operator = await addRole('operator');
  const { user } = (await operator('GET', '/api/session')).data;
  const power = action => operator('POST', path + '/power', { action });
  const before = verifyAudit(config).lastSequence;

  const unavailable = await power('on');
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.data.error, 'not_available');
  const unavailableBoot = await power('reset-bios');
  assert.equal(unavailableBoot.status, 502);
  assert.equal(unavailableBoot.data.error, 'amt_error');

  let reachedClient;
  let resume;
  const waiting = new Promise(resolve => { reachedClient = resolve; });
  const release = new Promise(resolve => { resume = resolve; });
  const sendPower = AmtClient.prototype.power;
  t.mock.method(AmtClient.prototype, 'power', async function (...args) {
    reachedClient();
    await release;
    return sendPower.apply(this, args);
  });
  const pending = power('off-hard');
  try {
    assert.equal(await Promise.race([waiting, pending]), undefined);
    const busy = await power('off-soft');
    assert.equal(busy.status, 409);
    assert.equal(busy.data.error, 'not_available');
    assert.equal(verifyAudit(config).lastSequence, before);
  } finally {
    resume();
  }
  assert.equal((await pending).status, 202);
  await waitForPower(operator, 'off');
  assert.equal(verifyAudit(config).lastSequence, before + 2);

  store.update(state => Object.assign(state.devices.find(row => row.id === id), {
    host: '192.0.2.11', connectionRevision: randomUUID(),
  }));
  const disallowed = await power('on');
  assert.equal(disallowed.status, 422);
  assert.equal(disallowed.data.error, 'host_not_allowed');
  assert.equal(verifyAudit(config).lastSequence, before + 2);

  const denials = audit.query(new URLSearchParams({ type: 'denied', deviceId: id }), user).items;
  assert.equal(denials.length, 4);
  for (const [action, error] of [['on', 'not_available'], ['reset-bios', 'amt_error'], ['off-soft', 'busy'], ['on', 'host_not_allowed']]) {
    const event = denials.find(row => row.details.action === action && row.details.error === error);
    assert.equal(event?.user, user.username);
    assert.equal(event.deviceId, id);
    assert.equal(event.deviceName, name);
    assert.equal(event.ok, false);
    assert.deepEqual(event.details, { route: 'POST /api/devices/:id/power', error, action, count: 1 });
  }
  const dispatched = audit.query(new URLSearchParams({ type: 'power', deviceId: id }), user).items;
  assert.deepEqual(dispatched.map(row => [row.details.action, row.details.phase, row.ok]), [
    ['off-hard', 'result', true], ['off-hard', 'requested', true],
  ]);
  assert.equal(dispatched[0].details.operationId, dispatched[1].details.operationId);
  await app.close();
  assert.equal(verifyAudit(config).denialRecords, 4);
  const checkpoint = readFileSync(join(config.dataDir, 'audit-denied-checkpoint.json'), 'utf8');
  assert.ok(!checkpoint.includes(amtPassword));
});

test('假 AMT 拒绝已派发的电源命令时保留主链意图和结果', async t => {
  const { app, admin, host, username, amtPassword } = await fixture(t, { omitClasses: ['CIM_PowerManagementService'] });
  const { audit, config } = app.runtime;
  const added = await admin('POST', '/api/devices', { name: '测试设备', host, amtUser: username, amtPassword });
  assert.equal(added.status, 201);
  await waitForPower(admin, 'on');
  const before = verifyAudit(config).lastSequence;
  const response = await admin('POST', `/api/devices/${added.data.id}/power`, { action: 'off-hard' });
  assert.equal(response.status, 502);
  assert.equal(response.data.error, 'amt_error');
  const records = audit.query(new URLSearchParams({ type: 'power', deviceId: added.data.id }), null).items;
  assert.deepEqual(records.map(row => [row.details.phase, row.ok]), [['result', false], ['requested', true]]);
  assert.equal(records[0].details.error, 'amt_error');
  assert.equal(records[0].details.operationId, records[1].details.operationId);
  assert.equal(verifyAudit(config).lastSequence, before + 2);
  assert.deepEqual(audit.query(new URLSearchParams({ type: 'denied' }), null).items, []);
});

test('电源派发使用当前会话和角色，拒绝时假 AMT 状态不变', async t => {
  const { app, admin, addRole, host, username, amtPassword } = await fixture(t);
  const { audit, store } = app.runtime;
  const created = await admin('POST', '/api/devices', { name: '演示设备', host, amtUser: username, amtPassword });
  assert.equal(created.status, 201);
  const path = '/api/devices/' + created.data.id;
  await waitForPower(admin, 'on');
  const operator = await addRole('operator');
  const { user } = (await operator('GET', '/api/session')).data;

  const originalRecord = audit.record;
  async function changeBeforeDispatch(change) {
    audit.record = record => {
      const saved = originalRecord(record);
      if (record.type === 'power' && record.details.phase === 'requested') store.update(change);
      return saved;
    };
    try {
      return await operator('POST', path + '/power', { action: 'off-hard' });
    } finally {
      audit.record = originalRecord;
    }
  }

  const roleDenied = await changeBeforeDispatch(state => { state.users.find(row => row.id === user.id).role = 'viewer'; });
  assert.equal(roleDenied.status, 403);
  assert.equal(roleDenied.data.error, 'forbidden');
  store.update(state => { state.users.find(row => row.id === user.id).role = 'operator'; });
  const sessionDenied = await changeBeforeDispatch(state => {
    state.sessions = state.sessions.filter(row => row.userId !== user.id);
  });
  assert.equal(sessionDenied.status, 401);
  assert.equal(sessionDenied.data.error, 'unauthenticated');
  assert.equal((await admin('GET', path + '?fresh=1')).data.power.state, 'on');
  const records = audit.query(new URLSearchParams({ type: 'power', deviceId: created.data.id }), user).items;
  for (const code of ['forbidden', 'unauthenticated']) {
    const result = records.find(row => row.details.error === code);
    assert.equal(result?.ok, false);
    const operation = records.filter(row => row.details.operationId === result.details.operationId);
    assert.deepEqual(operation.map(row => row.details.phase), ['result', 'requested']);
  }
  assert.deepEqual(audit.query(new URLSearchParams({ type: 'denied' }), user).items, []);
});

test('后台只读电源，凭据被拒后跨重启暂停，手动测试或改凭据才恢复', async t => {
  const logLines = [];
  t.mock.method(console, 'error', (line) => logLines.push(String(line)));
  const { fake, admin, host, username, amtPassword, wrongPassword, restart } = await fixture(t);
  const added = await admin('POST', '/api/devices', {
    name: '状态测试设备', host, amtUser: username, amtPassword,
  });
  assert.equal(added.status, 201);
  const path = '/api/devices/' + added.data.id;
  await waitForPower(admin, 'on');
  const powerOnly = fake.stats();
  assert.equal(powerOnly.credentialChecks, 2);
  const overview = await admin('GET', path);
  assert.equal(overview.status, 200);
  assert.ok(overview.data.overview);
  assert.ok(fake.stats().credentialChecks > powerOnly.credentialChecks + 2);

  fake.setPassword(wrongPassword);
  await waitForDevice(admin, row => row.reachable === false);
  const rejected = fake.stats();
  assert.equal((await admin('GET', path + '?fresh=1')).data.reachable, false);
  assert.equal((await admin('GET', path + '/hardware')).data.error, 'amt_auth_failed');
  assert.equal((await admin('PATCH', path, { note: '编辑备注不恢复探测' })).status, 200);
  await delay(2_100);
  assert.deepEqual(fake.stats(), rejected);
  assert.equal((await admin('POST', path + '/test')).data.ok, false);
  assert.equal(fake.stats().credentialChecks, rejected.credentialChecks + 1);

  const beforeRestart = fake.stats();
  const { app, admin: restarted } = await restart();
  assert.equal((await restarted('GET', path + '?fresh=1')).data.reachable, false);
  await delay(1_100);
  assert.deepEqual(fake.stats(), beforeRestart);
  fake.setPassword(amtPassword);
  assert.equal((await restarted('POST', path + '/test')).data.ok, true);
  assert.equal((await restarted('GET', path)).data.reachable, true);

  fake.setPassword(wrongPassword);
  const older = app.runtime.devices.destination(added.data.id, 'wsman');
  await waitForDevice(restarted, row => row.reachable === false);
  assert.equal((await restarted('PATCH', path, { amtPassword: wrongPassword })).status, 200);
  app.runtime.devices.rejectAuthentication(added.data.id, older.revision, older.authGeneration);
  await waitForPower(restarted, 'on');

  const rejectionLogs = logLines.filter(line => line.includes('amt.auth_failed'));
  assert.equal(rejectionLogs.length, 2);
  for (const line of rejectionLogs) {
    const record = JSON.parse(line);
    assert.deepEqual(Object.keys(record).sort(), ['deviceId', 'event', 'level', 'message', 'time']);
    assert.equal(record.deviceId, added.data.id);
    assert.ok(!line.includes(amtPassword) && !line.includes(wrongPassword) && !line.includes(username));
  }
});
