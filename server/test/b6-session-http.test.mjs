import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { parseConfig } from '../config.mjs';
import { createFirstAdmin } from '../identity.mjs';
import { startServer } from '../service.mjs';
import { initKey } from '../store.mjs';
import { codeNow } from './totp-helper.mjs';

const minute = 60_000;
const testOptions = { timeout: 20_000 };
const fakePassword = () => randomBytes(24).toString('base64url');

function client(origin) {
  const cookies = new Map();
  let csrf;
  const cookie = () => [...cookies].map(([key, value]) => `${key}=${value}`).join('; ');

  async function request(method, path, status, { body, sendCsrf = true } = {}) {
    const headers = { origin, cookie: cookie() };
    if (sendCsrf && csrf) headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(origin + path, {
      method, headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}`);
    for (const entry of response.headers.getSetCookie()) {
      const pair = entry.split(';', 1)[0];
      const separator = pair.indexOf('=');
      const name = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (value) cookies.set(name, value);
      else cookies.delete(name);
    }
    const data = text ? JSON.parse(text) : null;
    if (path === '/api/session' && status === 200) csrf = data.csrfToken;
    return data;
  }

  const session = () => request('GET', '/api/session', 200);
  const sessions = () => request('GET', '/api/account/sessions', 200);
  return { request, cookie, session, sessions };
}

async function fixture(t) {
  let clock = Date.UTC(2026, 11, 6);
  t.mock.method(Date, 'now', () => clock);
  const directory = fs.mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'amt-b6-session-'));
  let app;
  t.after(async () => {
    try { await app?.close(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  const host = '192.0.2.10';
  const dataDir = join(directory, 'data');
  const config = parseConfig({
    mode: 'demo', host: '127.0.0.1', port: 0, allowHttp: true,
    dataDir, keyFile: join(directory, 'key'),
    localFake: { host, wsmanSocket: join(directory, 'wsman.sock'), redirectionSocket: join(directory, 'redir.sock') },
    allowedTargets: [{ address: host, ports: [16992, 16994] }],
  });
  initKey(config);
  app = await startServer(config);
  const account = { username: 'sessionadmin', password: fakePassword() };
  await createFirstAdmin(app.runtime, account);
  return { account, host, dataDir, client: () => client(app.origin), advance: time => { clock += time; } };
}

async function login(account, user, recoveryCode) {
  const step = await user.request('POST', '/api/auth/login', 200, { body: account });
  if (recoveryCode === undefined) assert.equal(step.next, 'done');
  else {
    assert.equal(step.next, 'totp');
    await user.request('POST', '/api/auth/totp', 200, { body: { recoveryCode } });
  }
  return user.session();
}

async function enroll(user) {
  const { secret } = await user.request('POST', '/api/account/totp/setup', 200);
  const { recoveryCodes } = await user.request('POST', '/api/account/totp/enable', 200, { body: { code: codeNow(secret) } });
  await user.session();
  return { secret, recoveryCodes };
}

async function reauthRequired(user, { method, path, body }) {
  const error = await user.request(method, path, 403, { body });
  assert.equal(error.error, 'reauth_required', `${method} ${path}`);
  assert.equal(error.message, '这一步要再验证一次身份。');
}

test('验收 19 · 实际写接口再验证后可重试，两个原会话继续有效', testOptions, async t => {
  const f = await fixture(t);
  const current = f.client();
  const other = f.client();
  await login(f.account, current);
  const { secret, recoveryCodes } = await enroll(current);
  await current.request('PATCH', '/api/settings', 200, { body: { requireTotp: false } });
  const { user: target } = await current.request('POST', '/api/users', 201, {
    body: { username: 'edituser', displayName: '待编辑的账号', role: 'viewer' },
  });
  const otherInfo = await login(f.account, other, recoveryCodes[0]);
  const currentInfo = await current.session();
  const myRecord = (await current.sessions()).find(session => session.current);
  const otherRecord = (await other.sessions()).find(session => session.current);
  assert.ok(myRecord && otherRecord && myRecord.id !== otherRecord.id);
  const currentCookie = current.cookie();
  const otherCookie = other.cookie();
  const settings = { method: 'PATCH', path: '/api/settings', body: { defaultDesktopQuality: 'gray' }, status: 200 };

  const addDevice = {
    method: 'POST', path: '/api/devices', status: 201,
    body: { name: '本地会话验收设备', host: f.host, amtUser: 'fakeamt', amtPassword: fakePassword() },
  };
  f.advance(5 * minute + 1);
  await reauthRequired(current, addDevice);
  await current.request('POST', '/api/account/reauth', 204, {
    body: { password: f.account.password, code: codeNow(secret) },
  });
  const device = await current.request(addDevice.method, addDevice.path, addDevice.status, { body: addDevice.body });
  await reauthRequired(other, settings);
  assert.equal((await other.session()).expiresAt, otherInfo.expiresAt);

  f.advance(5 * minute + 1);
  const userPath = `/api/users/${target.id}`;
  const devicePath = `/api/devices/${device.id}`;
  const actions = [
    { method: 'POST', path: '/api/users', status: 201, body: { username: 'newviewer', displayName: '新增只读账号', role: 'viewer' } },
    { method: 'PATCH', path: userPath, status: 200, body: { displayName: '已编辑的账号' } },
    { method: 'POST', path: `${userPath}/reset-password`, status: 200 },
    { method: 'POST', path: `${userPath}/reset-totp`, status: 204 },
    { method: 'DELETE', path: userPath, status: 204 },
    settings,
    { method: 'PATCH', path: devicePath, status: 200, body: { note: '重新验证后修改备注' } },
    { method: 'PATCH', path: devicePath, status: 200, body: { amtPassword: fakePassword() } },
    { method: 'DELETE', path: devicePath, status: 204 },
  ];
  const disable = {
    method: 'POST', path: '/api/account/totp/disable', status: 204,
    body: { password: f.account.password, code: codeNow(secret) },
  };
  for (const action of [...actions, disable]) await reauthRequired(current, action);
  await current.request('POST', '/api/account/reauth', 204, {
    body: { password: f.account.password, recoveryCode: recoveryCodes[1] },
  });
  for (const action of actions) await current.request(action.method, action.path, action.status, { body: action.body });

  assert.equal(currentCookie === current.cookie(), true);
  assert.equal(otherCookie === other.cookie(), true);
  assert.equal((await current.session()).expiresAt, currentInfo.expiresAt);
  assert.equal((await other.session()).expiresAt, otherInfo.expiresAt);
  const originals = await current.sessions();
  assert.equal(originals.length, 2);
  assert.ok(originals.some(session => session.current && session.id === myRecord.id));
  assert.ok(originals.some(session => !session.current && session.id === otherRecord.id));
  await reauthRequired(other, settings);

  await current.request(disable.method, disable.path, disable.status, { body: disable.body });
  assert.equal((await current.session()).user.totpEnabled, false);
});

function observeFileWrites(t, directory) {
  const prefix = directory + sep;
  const tracked = new Set();
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  const originalWrite = fs.writeFileSync;
  let writes = 0;
  const within = path => typeof path === 'string' && path.startsWith(prefix);
  const open = t.mock.method(fs, 'openSync', (path, ...args) => {
    const fd = originalOpen(path, ...args);
    if (within(path)) tracked.add(fd);
    return fd;
  });
  const close = t.mock.method(fs, 'closeSync', fd => {
    tracked.delete(fd);
    return originalClose(fd);
  });
  const write = t.mock.method(fs, 'writeFileSync', (path, ...args) => {
    const result = originalWrite(path, ...args);
    if (within(path) || tracked.has(path)) writes++;
    return result;
  });
  // 文件系统的 ESM 导出由服务器模块直接使用。保留实际 I/O，仅计数本测试目录。
  syncBuiltinESMExports();
  return {
    count: () => writes,
    restore() {
      open.mock.restore();
      close.mock.restore();
      write.mock.restore();
      syncBuiltinESMExports();
    },
  };
}

test('验收 20、24 · 60 秒轮询不续期，数据目录写入少于十次', testOptions, async t => {
  const f = await fixture(t);
  const user = f.client();
  await login(f.account, user);
  await enroll(user);
  const writes = observeFileWrites(t, f.dataDir);
  try {
    await user.request('PATCH', '/api/settings', 200, { body: { requireTotp: false, idleTimeoutMin: 1 } });
    const start = writes.count();
    assert.ok(start > 0, '写入计数器须能观察到实际的设置落盘');
    for (let second = 0; second < 60; second++) {
      await user.request('GET', '/api/devices', 200);
      f.advance(1000);
    }
    const pollWrites = writes.count() - start;
    assert.ok(pollWrites <= 9, `60 次轮询产生了 ${pollWrites} 次数据文件写入`);
    t.diagnostic(`60 次轮询产生了 ${pollWrites} 次数据文件写入`);
  } finally {
    writes.restore();
  }
  const expired = await user.request('GET', '/api/session', 401);
  assert.equal(expired.error, 'unauthenticated');
});

test('验收 20 · 合法 touch 和业务写入续期，拒绝的请求不续期', testOptions, async t => {
  const f = await fixture(t);
  const user = f.client();
  const initial = await login(f.account, user);
  await enroll(user);
  // 保存时已超过新的闲置期限，但请求在原期限内，保存操作本身须算活动。
  f.advance(90_000);
  await user.request('PATCH', '/api/settings', 200, { body: { requireTotp: false, idleTimeoutMin: 1 } });
  assert.equal((await user.sessions())[0].lastSeenAt, new Date(Date.now()).toISOString());

  f.advance(45_000);
  await user.request('POST', '/api/session/touch', 204);
  assert.equal((await user.sessions())[0].lastSeenAt, new Date(Date.now()).toISOString());
  f.advance(45_000);
  assert.equal((await user.session()).expiresAt, initial.expiresAt);
  await user.request('PATCH', '/api/settings', 200, { body: { defaultDesktopQuality: 'gray' } });
  assert.equal((await user.sessions())[0].lastSeenAt, new Date(Date.now()).toISOString());

  f.advance(minute - 1);
  assert.equal((await user.request('POST', '/api/session/touch', 403, { sendCsrf: false })).error, 'csrf');
  assert.equal((await user.request('PATCH', '/api/settings', 422, { body: { idleTimeoutMin: 0 } })).error, 'validation');
  f.advance(1);
  assert.equal((await user.request('POST', '/api/session/touch', 401)).error, 'unauthenticated');
});
