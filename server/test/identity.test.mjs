import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openAudit } from '../audit.mjs';
import { parseConfig } from '../config.mjs';
import { ApiError } from '../errors.mjs';
import { totpCode, TOTP_STEP_MS } from '../identity-crypto.mjs';
import { createFirstAdmin, createIdentity } from '../identity.mjs';
import { initKey, openStore } from '../store.mjs';

const fakePassword = () => randomBytes(24).toString('base64url');
const source = '127.0.0.1';

function codeAt(secret, time) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map(character => alphabet.indexOf(character).toString(2).padStart(5, '0')).join('');
  const secretBytes = Buffer.from(bits.match(/.{8}/g).map(byte => Number.parseInt(byte, 2)));
  return totpCode(secretBytes, time);
}

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'amt-identity-'));
  const config = parseConfig({ dataDir: join(dir, 'data'), keyFile: join(dir, 'key'), allowHttp: true, ...options });
  let store, audit, identity;
  let time = Date.UTC(2026, 11, 5, 12);
  const revocations = [];
  const runtime = {
    config, version: 'local-test', startedAt: new Date(time).toISOString(), now: () => time,
    active: {
      revokeUser: id => revocations.push(['user', id]),
      revokeSession: id => revocations.push(['session', id]),
    },
  };
  function reopen() {
    audit?.close();
    store?.close();
    store = openStore(config);
    audit = openAudit(config, store);
    Object.assign(runtime, { store, audit });
    identity = createIdentity(runtime);
  }
  t.after(() => {
    try { audit?.close(); } finally {
      try { store?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });
  initKey(config);
  reopen();

  const account = { username: 'administrator', displayName: '测试管理员', password: fakePassword() };
  async function request(method, path, { body = {}, jar = new Map(), ip = source, https = false } = {}) {
    const cookies = new Map();
    const ctx = {
      path, method, body, ip, https,
      req: { headers: { cookie: [...jar].map(([key, token]) => `${key}=${token}`).join('; '), 'user-agent': 'Local test' } },
      res: { getHeader: key => cookies.get(key), setHeader: (key, value) => cookies.set(key, value) },
      send(status, data) { this.result = { status, data }; },
      audit(type, summary, ok = true, details = {}) {
        audit.record({ type, summary, ok, details, ip, user: this.user?.username ?? null });
      },
    };
    identity.authenticate(ctx);
    try {
      assert.equal(await identity.handle(ctx), true);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      ctx.send(error.status, { error: error.code, message: error.message, ...error.extra });
    }
    const setCookies = cookies.get('Set-Cookie') ?? [];
    for (const cookie of setCookies) {
      const [pair] = cookie.split(';');
      const equals = pair.indexOf('=');
      const name = pair.slice(0, equals);
      if (cookie.includes('Max-Age=0')) jar.delete(name);
      else jar.set(name, pair.slice(equals + 1));
    }
    return { ...ctx.result, setCookies, jar };
  }
  const login = (body = account, options = {}) => request('POST', '/api/auth/login', { ...options, body });
  return {
    runtime, account, revocations, reopen, request, login, now: () => time, advance: ms => { time += ms; },
    validate: id => identity.validateSession(id), seed: () => createFirstAdmin(runtime, account),
  };
}

function assertCookie(cookie) {
  assert.match(cookie, /^__Host-amt_\w+=[A-Za-z0-9_-]{43};/);
  for (const attribute of ['Path=/', 'HttpOnly', 'SameSite=Strict', 'Secure']) assert.ok(cookie.split('; ').includes(attribute));
  assert.ok(!cookie.includes('Domain='));
}

test('无默认管理员，设置两步验证，密码步骤与正式会话隔离，拒绝重放', async t => {
  const f = fixture(t);
  assert.equal(f.runtime.store.state.users.length, 0);
  await assert.rejects(createFirstAdmin(f.runtime, { ...f.account, password: f.account.username }), { code: 'weak_password' });
  const admin = await f.seed();
  await assert.rejects(f.seed(), { code: 'duplicate' });
  const first = await f.login(f.account, { https: true });
  assert.deepEqual(first.data, { next: 'done' });
  assertCookie(first.setCookies.find(cookie => cookie.startsWith('__Host-amt_session=')));
  const before = new Map(first.jar);
  const options = { jar: first.jar, https: true };
  assert.equal((await f.request('GET', '/api/session', options)).data.user.mustEnrollTotp, true);
  assert.equal((await f.request('GET', '/api/users', options)).data.error, 'setup_required');

  const setup = (await f.request('POST', '/api/account/totp/setup', options)).data;
  assert.match(setup.secret, /^[A-Z2-7]{32}$/);
  assert.equal(new URL(setup.otpauthUrl).searchParams.get('secret') === setup.secret, true);
  assert.match(setup.qrSvg, /^<svg[\s\S]+<\/svg>$/);
  const sameSetup = (await f.request('POST', '/api/account/totp/setup', options)).data;
  assert.equal(sameSetup.secret === setup.secret, true);
  const enrollmentCode = codeAt(setup.secret, f.now());
  const enabled = await f.request('POST', '/api/account/totp/enable', { ...options, body: { code: enrollmentCode } });
  assert.equal(enabled.status, 200);
  const recoveryCodes = enabled.data.recoveryCodes;
  assert.equal(new Set(recoveryCodes).size, 10);
  assert.equal((await f.request('GET', '/api/session', { jar: before, https: true })).status, 401);
  assert.equal((await f.request('GET', '/api/session', options)).data.user.totpEnabled, true);

  const transition = await f.login(f.account, { https: true });
  const otherTransition = await f.login(f.account, { https: true });
  assert.deepEqual(transition.data, { next: 'totp' });
  assertCookie(transition.setCookies.find(cookie => cookie.startsWith('__Host-amt_login=')));
  assert.equal(transition.jar.has('__Host-amt_session'), false);
  assert.equal((await f.request('GET', '/api/session', { jar: transition.jar, https: true })).status, 401);
  const second = (jar, body) => f.request('POST', '/api/auth/totp', { jar, body, https: true });
  assert.equal((await second(transition.jar, { code: enrollmentCode })).data.error, 'bad_code');
  f.advance(2 * TOTP_STEP_MS);
  const newCode = codeAt(setup.secret, f.now());
  const concurrent = await Promise.all([second(transition.jar, { code: newCode }), second(otherTransition.jar, { code: newCode })]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 401]);
  const success = concurrent.find(response => response.status === 200);
  assert.equal(success.jar.has('__Host-amt_login'), false);
  const unused = concurrent.find(response => response.status === 401);
  assert.equal((await second(unused.jar, { recoveryCode: recoveryCodes[0].toLowerCase() })).status, 200);
  const newChallenge = (await f.login(f.account, { https: true })).jar;
  assert.equal((await second(newChallenge, { recoveryCode: recoveryCodes[0] })).data.error, 'bad_code');
  assert.equal((await f.request('POST', '/api/account/totp/disable', options)).data.error, 'totp_required');

  const location = f.runtime.config.dataDir;
  const disk = readFileSync(join(location, 'state.json'), 'utf8');
  const logs = readdirSync(location).filter(name => name.endsWith('.jsonl')).map(name => readFileSync(join(location, name), 'utf8')).join('\n');
  const privateValues = [setup.secret, f.account.password, ...recoveryCodes, ...first.jar.values()];
  for (const value of privateValues) {
    assert.equal(disk.includes(value), false);
    assert.equal(logs.includes(value), false);
  }
  const stored = f.runtime.store.state.users.find(user => user.id === admin.id);
  assert.equal(stored.passwordHash.scheme, 'scrypt-v1');
  assert.equal(stored.totp.recoveryHashes.length, 9);
  assert.equal((await f.request('PATCH', '/api/settings', { ...options, body: { requireTotp: false } })).status, 200);
  f.advance(2 * TOTP_STEP_MS);
  const old = new Map(options.jar);
  const disable = await f.request('POST', '/api/account/totp/disable', {
    ...options, body: { password: f.account.password, code: codeAt(setup.secret, f.now()) },
  });
  assert.equal(disable.status, 204);
  assert.equal((await f.request('GET', '/api/session', options)).data.user.totpEnabled, false);
  assert.equal((await f.request('GET', '/api/session', { jar: old, https: true })).status, 401);
  assert.equal((await f.request('GET', '/api/session', { jar: success.jar, https: true })).status, 401);
});

test('错误在账号与来源地址上独立计数，锁定与失败记录会保留，解锁后可以登录', async t => {
  const f = fixture(t);
  await f.seed();
  f.runtime.store.update(state => { state.settings.maxLoginFailures = 3; });
  const wrong = { ...f.account, password: fakePassword() };
  const tryPassword = (body, ip) => f.login(body, { ip });
  const firstWrong = await tryPassword(wrong, '127.0.0.2');
  const unknown = await tryPassword({ ...wrong, username: 'unknown' }, '127.0.0.6');
  assert.deepEqual(firstWrong.data, unknown.data);
  assert.equal((await tryPassword(wrong, '127.0.0.3')).status, 401);
  const lockedUser = await tryPassword(wrong, '127.0.0.4');
  assert.equal(lockedUser.status, 429);
  assert.equal(lockedUser.data.retryAfterSec, 900);
  f.reopen();
  assert.equal((await tryPassword(f.account, '127.0.0.5')).data.error, 'locked');
  assert.equal((await tryPassword({ ...wrong, username: 'unknown2' }, '127.0.0.6')).status, 401);
  assert.equal((await tryPassword({ ...wrong, username: 'unknown3' }, '127.0.0.6')).status, 429);
  assert.equal((await tryPassword({ ...wrong, username: 'unknown4' }, '127.0.0.6')).data.error, 'locked');
  const audit = f.runtime.audit.query(new URLSearchParams(), null).items;
  assert.equal(audit.filter(row => row.type === 'login.fail').length, 6);
  assert.equal(audit.filter(row => row.type === 'login.locked').length, 4);
  assert.ok(audit.filter(row => row.type === 'login.fail').every(row => row.user === null));
  f.advance(15 * 60_000 + 1);
  assert.equal((await tryPassword(f.account, '127.0.0.6')).status, 200);
});

test('闲置与最长时间分别到期，改密立即作废全部旧会话', async t => {
  const f = fixture(t);
  const admin = await f.seed();
  f.runtime.store.update(state => {
    Object.assign(state.settings, { requireTotp: false, idleTimeoutMin: 1, maxSessionHours: 0.25 });
  });
  const first = (await f.login()).jar;
  const firstInfo = (await f.request('GET', '/api/account/sessions', { jar: first })).data;
  assert.equal(firstInfo.length, 1);
  assert.equal(firstInfo[0].current, true);
  assert.equal(firstInfo[0].id === first.get('amt_session'), false);
  f.advance(30_000);
  const second = (await f.login()).jar;
  f.advance(30_000);
  assert.equal(f.validate(firstInfo[0].id), null);
  assert.equal((await f.request('GET', '/api/session', { jar: first })).status, 401);
  const secondInfo = (await f.request('GET', '/api/session', { jar: second })).data;
  assert.equal(secondInfo.idleTimeoutSec, 60);
  while (f.now() + 30_000 < Date.parse(secondInfo.expiresAt)) {
    f.advance(30_000);
    assert.equal((await f.request('GET', '/api/session', { jar: second })).status, 200);
  }
  f.advance(30_000);
  assert.equal((await f.request('GET', '/api/session', { jar: second })).status, 401);

  const current = (await f.login()).jar;
  const other = (await f.login()).jar;
  const previous = new Map(current);
  const next = fakePassword();
  const change = await f.request('POST', '/api/account/password', { jar: current, body: { current: f.account.password, next } });
  assert.equal(change.status, 204);
  assert.equal((await f.request('GET', '/api/session', { jar: previous })).status, 401);
  assert.equal((await f.request('GET', '/api/session', { jar: other })).status, 401);
  assert.equal((await f.request('GET', '/api/session', { jar: current })).status, 200);
  assert.deepEqual(f.revocations.at(-1), ['user', admin.id]);
  assert.equal((await f.login()).data.error, 'bad_credentials');
  assert.equal((await f.login({ ...f.account, password: next })).status, 200);
});

test('用户变更要求管理员近期验证，可撤销会话，停用与重置即时生效', async t => {
  const f = fixture(t);
  const admin = await f.seed();
  f.runtime.store.update(state => { state.settings.requireTotp = false; });
  const jar = (await f.login()).jar;
  const request = (method, path, body = {}) => f.request(method, path, { jar, body });
  const firstId = (await request('GET', '/api/account/sessions')).data[0].id;
  assert.equal((await request('DELETE', `/api/users/${admin.id}`)).data.error, 'last_admin');
  const viewer = await request('POST', '/api/users', { username: 'readuser', displayName: '只读测试', role: 'viewer' });
  assert.equal(viewer.status, 201);
  const id = viewer.data.user.id;
  const nextAdmin = await request('POST', '/api/users', { username: 'secondadmin', displayName: '另一管理员', role: 'admin' });
  assert.equal(nextAdmin.status, 201);
  assert.equal((await request('PATCH', `/api/users/${admin.id}`, { disabled: true })).data.error, 'self_forbidden');
  const user = { username: 'readuser', password: viewer.data.tempPassword };
  const viewerJar = (await f.login(user)).jar;
  const viewerRequest = (method, path, body = {}) => f.request(method, path, { jar: viewerJar, body });
  assert.equal((await viewerRequest('GET', '/api/session')).data.user.mustChangePassword, true);
  assert.equal((await viewerRequest('GET', '/api/users')).data.error, 'setup_required');
  assert.equal((await viewerRequest('POST', '/api/account/password', { current: user.password, next: user.password })).data.error, 'weak_password');
  const viewerPassword = fakePassword();
  assert.equal((await viewerRequest('POST', '/api/account/password', { current: user.password, next: viewerPassword })).status, 204);
  user.password = viewerPassword;
  assert.equal((await viewerRequest('GET', '/api/users')).data.error, 'forbidden');
  assert.equal((await viewerRequest('DELETE', `/api/account/sessions/${firstId}`)).status, 404);
  const secondViewer = (await f.login(user)).jar;
  const all = (await viewerRequest('GET', '/api/account/sessions')).data;
  assert.equal(all.length, 2);
  const other = all.find(item => !item.current);
  assert.equal((await viewerRequest('DELETE', `/api/account/sessions/${other.id}`)).status, 204);
  assert.equal((await f.request('GET', '/api/session', { jar: secondViewer })).status, 401);
  assert.deepEqual(f.revocations.at(-1), ['session', other.id]);

  assert.equal((await request('POST', `/api/users/${id}/reset-totp`)).status, 204);
  assert.equal((await viewerRequest('GET', '/api/session')).status, 401);
  const live = (await f.login(user)).jar;
  assert.equal((await request('PATCH', `/api/users/${id}`, { disabled: true })).data.disabled, true);
  assert.equal((await f.request('GET', '/api/session', { jar: live })).status, 401);
  assert.equal((await f.login(user)).data.error, 'bad_credentials');
  assert.equal((await request('PATCH', `/api/users/${id}`, { disabled: false })).data.disabled, false);
  const beforeReset = (await f.login(user)).jar;
  const reset = await request('POST', `/api/users/${id}/reset-password`);
  assert.equal(reset.status, 200);
  assert.equal((await f.request('GET', '/api/session', { jar: beforeReset })).status, 401);
  assert.equal((await f.login(user)).status, 401);
  const temporary = (await f.login({ ...user, password: reset.data.tempPassword })).jar;
  assert.equal((await f.request('GET', '/api/session', { jar: temporary })).data.user.mustChangePassword, true);

  f.advance(5 * 60_000);
  assert.equal((await request('GET', '/api/users')).status, 200);
  assert.equal((await request('DELETE', `/api/users/${id}`)).data.error, 'reauth_required');
  const refreshed = await f.login(f.account, { jar });
  assert.equal(refreshed.status, 200);
  assert.equal((await request('DELETE', `/api/users/${id}`)).status, 204);
  assert.equal((await f.request('GET', '/api/session', { jar: temporary })).status, 401);
  f.reopen();
  assert.equal((await request('POST', '/api/users', { username: user.username, displayName: '同名', role: 'viewer' })).data.error, 'duplicate');
});

test('设置严格校验，通知只发固定内容、仅允许服务器预先配置的目标', async t => {
  const f = fixture(t, {
    webhookOrigin: 'https://notification.invalid', allowedTargets: [{ address: '192.0.2.10', ports: [16992] }],
  });
  await f.seed();
  f.runtime.store.update(state => { state.settings.requireTotp = false; });
  const jar = (await f.login()).jar;
  const request = (method, path, body = {}) => f.request(method, path, { jar, body });
  const defaults = (await request('GET', '/api/settings')).data;
  assert.equal(defaults.idleTimeoutMin, 30);
  assert.equal(defaults.maxSessionHours, 12);
  assert.equal(defaults.maxLoginFailures, 5);
  assert.equal((await request('POST', '/api/settings/test-webhook')).data.ok, false);
  const bad = await request('PATCH', '/api/settings', { allowedTargets: [], maxLoginFailures: 1.5, notifyWebhookUrl: 'http://127.0.0.1:43456/path' });
  assert.equal(bad.status, 422);
  assert.deepEqual(Object.keys(bad.data.fields).sort(), ['maxLoginFailures', 'notifyWebhookUrl', 'settings']);
  const url = `https://notification.invalid/action/${randomBytes(16).toString('hex')}`;
  const updated = await request('PATCH', '/api/settings', { notifyWebhookUrl: url, lockoutMin: 7 });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.notifyWebhookUrl === url, true);
  assert.equal(updated.data.lockoutMin, 7);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  assert.equal((await request('POST', '/api/settings/test-webhook')).data.ok, true);
  assert.equal(fetch.mock.callCount(), 1);
  const [target, init] = fetch.mock.calls[0].arguments;
  assert.equal(target === url, true);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.deepEqual(JSON.parse(init.body), { type: 'test', message: 'AMT 跳板机测试通知' });
  const audit = f.runtime.audit.query(new URLSearchParams(), null).items;
  assert.ok(audit.some(row => row.type === 'settings.update'));
  assert.equal(JSON.stringify(audit).includes(url), false);
  const system = (await request('GET', '/api/system')).data;
  assert.deepEqual(system.allowedTargets, ['192.0.2.10']);
  assert.equal(system.https, false);
});
