import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openAudit } from '../audit.mjs';
import { parseConfig } from '../config.mjs';
import { ApiError } from '../errors.mjs';
import { sha256, totpCode, TOTP_STEP_MS } from '../identity-crypto.mjs';
import { clearAccountLoginLimits, createFirstAdmin, createIdentity } from '../identity.mjs';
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
    identity?.close();
    audit?.close();
    store?.close();
    store = openStore(config);
    audit = openAudit(config, store);
    Object.assign(runtime, { store, audit });
    identity = createIdentity(runtime);
    runtime.identity = identity;
  }
  t.after(() => {
    try { identity?.close(); } finally {
      try { audit?.close(); } finally {
        try { store?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
      }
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
        audit.record({ type, summary, ok, details, ip, user: this.user?.username ?? null, uid: this.user?.id ?? null });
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

async function enrollTotp(f, client) {
  const setup = await f.request('POST', '/api/account/totp/setup', client);
  assert.equal(setup.status, 200);
  const enabled = await f.request('POST', '/api/account/totp/enable', {
    ...client, body: { code: codeAt(setup.data.secret, f.now()) },
  });
  assert.equal(enabled.status, 200);
  return enabled.data.recoveryCodes;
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

test('待验证登录限额保留同源两个浏览器、其他来源和已有会话', async t => {
  const f = fixture(t);
  const admin = await f.seed();
  const ip = '192.0.2.10';
  const primary = { ip, jar: (await f.login(f.account, { ip })).jar };
  const recoveryCodes = await enrollTotp(f, primary);
  const clients = [ip, ip, '192.0.2.11'].map(ip => ({ ip, jar: new Map() }));
  for (const client of clients) {
    assert.deepEqual((await f.login(f.account, client)).data, { next: 'totp' });
  }

  const pending = f.runtime.store.state.challenges;
  const denied = await f.login(f.account, primary);
  assert.equal(denied.status, 429);
  assert.equal(denied.data.error, 'rate_limited');
  assert.equal(denied.data.retryAfterSec, 300);
  assert.deepEqual(denied.setCookies, []);
  assert.deepEqual(f.runtime.store.state.challenges, pending);
  assert.equal((await f.request('GET', '/api/session', primary)).status, 200);

  // 用临时状态填充已有位置，真实夹具仍只启动少量正常登录。
  f.runtime.store.update(state => {
    state.challenges.push(...Array.from({ length: 13 }, (_, index) => ({
      tokenHash: sha256(randomBytes(32)), userId: admin.id, ip: `192.0.2.${100 + index}`,
      expiresAt: f.now() + 15_000,
    })));
  });
  const full = f.runtime.store.state.challenges;
  const fourth = { ip: '192.0.2.12', jar: new Map() };
  const fullResponse = await f.login(f.account, fourth);
  assert.equal(fullResponse.status, 429);
  assert.equal(fullResponse.data.retryAfterSec, 15);
  assert.deepEqual(fullResponse.setCookies, []);
  assert.deepEqual(f.runtime.store.state.challenges, full);
  f.advance(15_000);
  assert.deepEqual((await f.login(f.account, fourth)).data, { next: 'totp' });
  assert.equal(f.runtime.store.state.challenges.length, 4);

  for (const [index, client] of [...clients, fourth].entries()) {
    const result = await f.request('POST', '/api/auth/totp', { ...client, body: { recoveryCode: recoveryCodes[index] } });
    assert.equal(result.status, 200);
    assert.equal((await f.request('GET', '/api/session', client)).status, 200);
  }
});

test('待验证登录签发预算按账号和来源独立，限速期间仍可完成验证', async t => {
  const f = fixture(t);
  await f.seed();
  const ip = '192.0.2.10';
  const primary = { ip, jar: (await f.login(f.account, { ip })).jar };
  const recoveryCodes = await enrollTotp(f, primary);

  const created = await f.request('POST', '/api/users', {
    ...primary, body: { username: 'otheruser', displayName: '同来源另一用户', role: 'viewer' },
  });
  assert.equal(created.status, 201);
  const secondAccount = { username: created.data.user.username, password: fakePassword() };
  const second = { ip, jar: new Map() };
  assert.equal((await f.login({ ...secondAccount, password: created.data.tempPassword }, second)).status, 200);
  assert.equal((await f.request('POST', '/api/account/password', {
    ...second, body: { current: created.data.tempPassword, next: secondAccount.password },
  })).status, 204);
  const secondRecoveryCodes = await enrollTotp(f, second);

  const client = { ip, jar: new Map() };
  for (let attempt = 0; attempt < 8; attempt++) {
    assert.deepEqual((await f.login(f.account, client)).data, { next: 'totp' });
  }
  assert.equal(f.runtime.store.state.challenges.length, 1);
  const pending = f.runtime.store.state.challenges;
  const limited = await f.login(f.account, client);
  assert.equal(limited.status, 429);
  assert.equal(limited.data.error, 'rate_limited');
  assert.equal(limited.data.retryAfterSec, 60);
  assert.deepEqual(limited.setCookies, []);
  assert.deepEqual(f.runtime.store.state.challenges, pending);

  const otherSource = { ip: '192.0.2.11', jar: new Map() };
  assert.deepEqual((await f.login(f.account, otherSource)).data, { next: 'totp' });
  assert.deepEqual((await f.login(secondAccount, second)).data, { next: 'totp' });
  assert.equal((await f.request('POST', '/api/auth/totp', {
    ...second, body: { recoveryCode: secondRecoveryCodes[0] },
  })).status, 200);
  assert.equal((await f.request('POST', '/api/auth/totp', {
    ...client, body: { recoveryCode: recoveryCodes[0] },
  })).status, 200);

  f.advance(60_000);
  assert.deepEqual((await f.login(f.account, client)).data, { next: 'totp' });
  assert.equal((await f.request('POST', '/api/auth/totp', {
    ...otherSource, body: { recoveryCode: recoveryCodes[1] },
  })).status, 200);
});

test('重开两步验证时只替换本会话的待绑定种子', async t => {
  const f = fixture(t);
  await f.seed();
  const current = { jar: (await f.login()).jar };
  const other = { jar: (await f.login()).jar };
  async function begin(session) {
    const setup = await f.request('POST', '/api/account/totp/setup', session);
    assert.equal(setup.status, 200);
    return setup.data;
  }
  function enable(session, code) {
    return f.request('POST', '/api/account/totp/enable', { ...session, body: { code } });
  }

  const original = await begin(current);
  const otherSetup = await begin(other);
  const otherHash = sha256(other.jar.get('amt_session'));
  const otherEnrollment = () => f.runtime.store.state.sessions.find(session => session.tokenHash === otherHash).enrollment;
  const otherPending = otherEnrollment();
  const restarted = await begin(current);
  assert.equal(new Set([original.secret, otherSetup.secret, restarted.secret]).size, 3);
  assert.deepEqual(otherEnrollment(), otherPending);

  // 六位验证码可能碰巧重合，选三个验证码窗口可区分的时刻再检查。
  const code = setup => codeAt(setup.secret, f.now());
  const accepts = (setup, value) => [-1, 0, 1].some(step =>
    codeAt(setup.secret, f.now() + step * TOTP_STEP_MS) === value);
  const deadline = f.now() + 9 * 60_000;
  while (accepts(restarted, code(original)) || accepts(otherSetup, code(restarted))) {
    f.advance(TOTP_STEP_MS);
    assert.ok(f.now() < deadline);
  }
  const oldCode = await enable(current, code(original));
  assert.equal(oldCode.status, 401);
  assert.equal(oldCode.data.error, 'bad_code');
  const otherSessionCode = await enable(other, code(restarted));
  assert.equal(otherSessionCode.status, 401);
  assert.equal(otherSessionCode.data.error, 'bad_code');

  const enabled = await enable(current, code(restarted));
  assert.equal(enabled.status, 200);
  assert.equal(enabled.data.recoveryCodes.length, 10);
  const alreadyEnabled = await f.request('POST', '/api/account/totp/setup', current);
  assert.equal(alreadyEnabled.status, 409);
  assert.equal(alreadyEnabled.data.error, 'not_available');
});

test('重开两步验证按账号限速，拒绝时保留待绑定种子', async t => {
  const f = fixture(t);
  await f.seed();
  const current = { jar: (await f.login()).jar };
  const other = { jar: (await f.login()).jar };
  const begin = session => f.request('POST', '/api/account/totp/setup', session);
  const updates = t.mock.method(f.runtime.store, 'update');

  const secrets = [];
  for (const session of [current, other, current, current]) {
    const setup = await begin(session);
    assert.equal(setup.status, 200);
    secrets.push(setup.data.secret);
  }
  assert.equal(new Set(secrets).size, 4);
  const limited = await begin(current);
  assert.equal(limited.status, 429);
  assert.equal(limited.data.error, 'rate_limited');
  assert.equal(limited.data.retryAfterSec, 60);
  assert.equal(Object.hasOwn(limited.data, 'secret'), false);

  f.advance(59_999);
  const sameAccount = await begin(other);
  assert.equal(sameAccount.status, 429);
  assert.equal(sameAccount.data.retryAfterSec, 1);
  assert.equal(updates.mock.callCount(), 4);

  f.advance(1);
  const renewed = await begin(other);
  assert.equal(renewed.status, 200);
  assert.ok(!secrets.includes(renewed.data.secret));
  const enabled = await f.request('POST', '/api/account/totp/enable', {
    ...current, body: { code: codeAt(secrets.at(-1), f.now()) },
  });
  assert.equal(enabled.status, 200);
});

test('锁定绑定来源，匿名审计只归属已知账号，正常来源仍可登录', async t => {
  const f = fixture(t);
  // 审计轮转与身份使用同一测试时钟，避免跨分钟的检查点写入混入锁定计数。
  t.mock.method(Date, 'now', f.now);
  const admin = await f.seed();
  f.runtime.store.update(state => { state.settings.maxLoginFailures = 3; });
  const updates = t.mock.method(f.runtime.store, 'update');
  const wrong = { ...f.account, password: fakePassword() };
  const tryPassword = (body, ip) => f.login(body, { ip });
  const firstWrong = await tryPassword(wrong, '127.0.0.2');
  const unknown = await tryPassword({ ...wrong, username: 'unknown' }, '127.0.0.6');
  assert.deepEqual(firstWrong.data, unknown.data);
  assert.equal((await tryPassword(wrong, '127.0.0.2')).status, 401);
  assert.equal(updates.mock.callCount(), 0);
  const lockedUser = await tryPassword(wrong, '127.0.0.2');
  assert.equal(lockedUser.status, 429);
  assert.equal(lockedUser.data.retryAfterSec, 900);
  assert.equal(updates.mock.callCount(), 1);
  assert.equal((await tryPassword(f.account, '127.0.0.2')).data.error, 'locked');
  assert.equal(updates.mock.callCount(), 1);
  f.reopen();
  assert.equal((await tryPassword(f.account, '127.0.0.2')).data.error, 'locked');
  assert.equal((await tryPassword(f.account, '127.0.0.5')).status, 200);
  assert.equal((await tryPassword({ ...wrong, username: 'unknown2' }, '127.0.0.6')).status, 401);
  assert.equal((await tryPassword({ ...wrong, username: 'unknown3' }, '127.0.0.6')).status, 429);
  assert.equal((await tryPassword(f.account, '127.0.0.6')).data.error, 'locked');
  const audit = f.runtime.audit.query(new URLSearchParams(), null).items;
  assert.ok(audit.some(row => row.type === 'login.fail' && row.user === null && row.details.account === admin.username));
  assert.ok(audit.some(row => row.type === 'login.locked' && row.details.account === admin.username));
  assert.equal(JSON.stringify(audit).includes('unknown'), false);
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
  assert.equal((await f.request('GET', '/api/session', { jar: first })).status, 200);
  assert.equal(f.validate(firstInfo[0].id).session.lastSeenAt, Date.parse(firstInfo[0].lastSeenAt));
  const second = (await f.login()).jar;
  f.advance(30_000);
  assert.equal(f.validate(firstInfo[0].id), null);
  assert.equal((await f.request('GET', '/api/session', { jar: first })).status, 401);
  const secondInfo = (await f.request('GET', '/api/session', { jar: second })).data;
  assert.equal(secondInfo.idleTimeoutSec, 60);
  while (f.now() + 30_000 < Date.parse(secondInfo.expiresAt)) {
    assert.equal((await f.request('POST', '/api/session/touch', { jar: second })).status, 204);
    f.advance(30_000);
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
  const forbidden = await request('DELETE', `/api/users/${id}`);
  assert.equal(forbidden.data.error, 'reauth_required');
  assert.equal(forbidden.data.message, '这一步要再验证一次身份。');
  assert.equal((await request('PATCH', '/api/settings', { idleTimeoutMin: 20 })).data.error, 'reauth_required');
  const refreshed = await request('POST', '/api/account/reauth', { password: f.account.password });
  assert.equal(refreshed.status, 204);
  assert.equal(refreshed.setCookies.length, 0);
  assert.equal((await request('PATCH', '/api/settings', { idleTimeoutMin: 20 })).status, 200);
  assert.equal((await request('DELETE', `/api/users/${id}`)).status, 204);
  assert.equal((await f.request('GET', '/api/session', { jar: temporary })).status, 401);
  f.reopen();
  assert.equal((await request('POST', '/api/users', { username: user.username, displayName: '同名', role: 'viewer' })).data.error, 'duplicate');
});

test('设置严格校验，通知只发固定内容、仅允许服务器预先配置的目标', async t => {
  const url = `https://notification.invalid/action/${randomBytes(16).toString('hex')}`;
  const f = fixture(t, {
    webhookUrl: url, allowedTargets: [{ address: '192.0.2.10', ports: [16992] }],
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
  const other = await request('PATCH', '/api/settings', { notifyWebhookUrl: `https://notification.invalid/other` });
  assert.equal(other.status, 422);
  assert.ok(other.data.message.includes('通知地址'));
  const updated = await request('PATCH', '/api/settings', { notifyWebhookUrl: url, lockoutMin: 7 });
  assert.equal(updated.status, 200);
  assert.match(updated.data.notifyWebhookUrl, /^https:\/\/configured-webhook\.invalid\/[A-Za-z0-9_-]{43}$/);
  assert.equal((await request('GET', '/api/settings')).data.notifyWebhookUrl, updated.data.notifyWebhookUrl);
  assert.equal(Object.hasOwn(f.runtime.store.state.settings, 'notifyWebhookUrl'), false);
  assert.equal(updated.data.lockoutMin, 7);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  assert.equal((await request('POST', '/api/settings/test-webhook')).data.ok, true);
  assert.equal(fetch.mock.callCount(), 1);
  const [target, init] = fetch.mock.calls[0].arguments;
  assert.equal(target === url, true);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.deepEqual(JSON.parse(init.body), { type: 'test', message: 'Doorward 测试通知' });
  const audit = f.runtime.audit.query(new URLSearchParams(), null).items;
  assert.ok(audit.some(row => row.type === 'settings.update'));
  assert.equal(JSON.stringify(audit).includes(url), false);
  const system = (await request('GET', '/api/system')).data;
  assert.deepEqual(system.allowedTargets, ['192.0.2.10:16992']);
  assert.equal(system.https, false);
  f.advance(5 * 60_000 + 1);
  assert.equal((await request('PATCH', '/api/settings', { notifyWebhookUrl: '' })).data.error, 'reauth_required');
  assert.equal((await request('POST', '/api/account/reauth', { password: f.account.password })).status, 204);
  assert.equal((await request('PATCH', '/api/settings', { notifyWebhookUrl: '' })).data.notifyWebhookUrl, '');
});

test('再次验证共享验证码和恢复码的防重放，只延长当前会话的验证时效', async t => {
  const f = fixture(t);
  const administrator = await f.seed();
  const jar = (await f.login()).jar;
  const current = (method, path, body = {}) => f.request(method, path, { jar, body });
  const { secret } = (await current('POST', '/api/account/totp/setup')).data;
  const { recoveryCodes } = (await current('POST', '/api/account/totp/enable', { code: codeAt(secret, f.now()) })).data;
  const other = (await f.login()).jar;
  assert.equal((await f.request('POST', '/api/auth/totp', { jar: other, body: { recoveryCode: recoveryCodes[0] } })).status, 200);
  const before = (await current('GET', '/api/session')).data;
  const beforeRows = (await current('GET', '/api/account/sessions')).data;
  const thisId = beforeRows.find(row => row.current).id;
  const otherId = beforeRows.find(row => !row.current).id;
  const otherAuthTime = f.validate(otherId).session.authenticatedAt;

  f.advance(5 * 60_000);
  assert.equal((await current('PATCH', '/api/settings', { idleTimeoutMin: 25 })).data.error, 'reauth_required');
  const password = f.account.password;
  const code = codeAt(secret, f.now());
  assert.equal((await current('POST', '/api/account/reauth', { password: fakePassword(), code })).data.error, 'bad_credentials');
  assert.equal((await current('POST', '/api/account/reauth', { password, code: '' })).data.error, 'bad_code');
  const refreshed = await current('POST', '/api/account/reauth', { password, code });
  assert.equal(refreshed.status, 204);
  assert.equal(refreshed.setCookies.length, 0);
  const after = (await current('GET', '/api/session')).data;
  assert.equal(before.csrfToken === after.csrfToken, true);
  assert.equal(before.expiresAt, after.expiresAt);
  assert.equal(f.validate(thisId).session.authenticatedAt, f.now());
  assert.equal(f.validate(otherId).session.authenticatedAt, otherAuthTime);
  assert.equal((await current('PATCH', '/api/settings', { idleTimeoutMin: 25 })).status, 200);
  const otherSettings = await f.request('PATCH', '/api/settings', { jar: other, body: { idleTimeoutMin: 30 } });
  assert.equal(otherSettings.data.error, 'reauth_required');
  assert.equal((await f.request('POST', '/api/account/reauth', { jar: other, body: { password, code } })).data.error, 'bad_code');
  const login = (await f.login()).jar;
  assert.equal((await f.request('POST', '/api/auth/totp', { jar: login, body: { code } })).data.error, 'bad_code');

  assert.equal((await current('POST', '/api/account/reauth', { password, recoveryCode: recoveryCodes[0] })).data.error, 'bad_code');
  assert.equal((await current('POST', '/api/account/reauth', { password, recoveryCode: recoveryCodes[1] })).status, 204);
  const repeated = await f.request('POST', '/api/auth/totp', { jar: login, body: { recoveryCode: recoveryCodes[1] } });
  assert.equal(repeated.data.error, 'bad_code');
  const audit = f.runtime.audit.query(new URLSearchParams(), null).items;
  assert.ok(audit.some(row => row.user === administrator.username && row.type === 'login.ok' && row.details.route === 'POST /api/account/reauth'));
  assert.ok(audit.some(row => row.user === administrator.username && row.type === 'login.fail' && row.details.route === 'POST /api/account/reauth'));

  f.runtime.store.update(state => { state.settings.maxLoginFailures = 3; });
  assert.equal((await f.login({ ...f.account, password: fakePassword() })).data.error, 'bad_credentials');
  assert.equal((await current('POST', '/api/account/reauth', { password, code: '' })).data.error, 'locked');
  assert.equal((await f.login()).data.error, 'locked');
});

test('设置镜像活动标记后暂停闲置，释放从当时起算，并保留最长会话限制', async t => {
  const f = fixture(t);
  await f.seed();
  f.runtime.store.update(state => {
    Object.assign(state.settings, { requireTotp: false, idleTimeoutMin: 1, maxSessionHours: 0.25 });
  });
  const jar = (await f.login()).jar;
  const { id } = (await f.request('GET', '/api/account/sessions', { jar })).data[0];
  const releaseFirst = f.runtime.identity.holdMedia(id);
  const releaseSecond = f.runtime.identity.holdMedia(id);
  f.advance(5 * 60_000);
  assert.equal(f.validate(id).session.idleExpiresAt, null);
  releaseFirst();
  releaseFirst();
  assert.equal(f.validate(id).session.idleExpiresAt, null);
  releaseSecond();
  assert.equal(f.validate(id).session.idleExpiresAt, f.now() + 60_000);

  const releaseLast = f.runtime.identity.holdMedia(id);
  f.advance(10 * 60_000);
  assert.equal(f.validate(id), null);
  releaseLast();
  assert.equal(f.runtime.identity.holdMedia(id), null);
  assert.equal((await f.request('POST', '/api/session/touch', { jar })).status, 401);
});

test('轮询 GET 和活动上报不会同步改写状态，正常关停合并最近活动', async t => {
  const f = fixture(t);
  await f.seed();
  const jar = (await f.login()).jar;
  const { id } = (await f.request('GET', '/api/account/sessions', { jar })).data[0];
  const path = join(f.runtime.config.dataDir, 'state.json');
  const before = statSync(path, { bigint: true });
  const persisted = f.runtime.store.state.sessions.find(row => row.id === id).lastSeenAt;
  for (let second = 0; second < 60; second++) {
    f.advance(1000);
    assert.equal((await f.request('GET', '/api/session', { jar })).status, 200);
  }
  assert.equal(f.validate(id).session.lastSeenAt, persisted);
  assert.equal((await f.request('POST', '/api/session/touch', { jar })).status, 204);
  assert.equal(f.validate(id).session.lastSeenAt, f.now());
  assert.equal(f.runtime.store.state.sessions.find(row => row.id === id).lastSeenAt, persisted);
  const unchanged = statSync(path, { bigint: true });
  assert.equal(unchanged.mtimeNs, before.mtimeNs);
  assert.equal(unchanged.ino, before.ino);
  f.reopen();
  assert.equal(f.runtime.store.state.sessions.find(row => row.id === id).lastSeenAt, f.now());
});

test('认证计数没有可用容量时拒绝新认证，恢复指定来源的独立桶', async t => {
  const f = fixture(t);
  await f.seed();
  const adminSession = (await f.login()).jar;
  f.runtime.store.update(state => {
    const expiresAt = f.now() + 60_000;
    state.limits = Object.fromEntries(Array.from({ length: 8192 }, (_, index) => [
      `ip:${sha256(`测试夹具 ${index}`)}`, { count: 1, expiresAt, lockedUntil: 0 },
    ]));
  });
  const options = { ip: '127.0.0.6' };
  assert.equal((await f.login(f.account, options)).data.error, 'rate_limited');
  const reauth = await f.request('POST', '/api/account/reauth', {
    ...options, jar: adminSession, body: { password: f.account.password },
  });
  assert.equal(reauth.data.error, 'rate_limited');
  assert.equal(Object.keys(f.runtime.store.state.limits).length, 8192);
  f.advance(60_000);
  assert.equal((await f.login(f.account, options)).status, 200);
  const targetSource = `ip:${sha256(options.ip)}`;
  const otherSource = `ip:${sha256('127.0.0.7')}`;
  const lock = { count: 5, expiresAt: f.now() + 60_000, lockedUntil: f.now() + 60_000 };
  const recovery = { limits: { [targetSource]: lock, [otherSource]: lock } };
  assert.equal(clearAccountLoginLimits(recovery, f.account.username), 0);
  assert.equal(clearAccountLoginLimits(recovery, f.account.username, options.ip), 1);
  assert.deepEqual(Object.keys(recovery.limits), [otherSource]);
});

test('临时密码签发后 72 小时失效，管理员重新签发后可再次登录', async t => {
  const f = fixture(t);
  await f.seed();
  f.runtime.store.update(state => { state.settings.requireTotp = false; });
  const admin = (await f.login()).jar;
  const response = await f.request('POST', '/api/users', {
    jar: admin, body: { username: 'temporary', displayName: '测试用户', role: 'viewer' },
  });
  assert.equal(response.status, 201);
  const { user, tempPassword } = response.data;
  const credentials = { username: user.username, password: tempPassword };
  const hours72 = 72 * 60 * 60_000;
  assert.equal(f.runtime.store.state.users.find(row => row.id === user.id).tempPasswordExpiresAt, f.now() + hours72);
  f.advance(hours72 - 1);
  const before = await f.login(credentials);
  assert.equal(before.status, 200);
  f.advance(1);
  assert.equal((await f.login(credentials)).data.error, 'bad_credentials');
  const refreshedAdmin = (await f.login()).jar;
  const reset = await f.request('POST', `/api/users/${user.id}/reset-password`, { jar: refreshedAdmin });
  assert.equal(reset.status, 200);
  assert.equal(f.runtime.store.state.users.find(row => row.id === user.id).tempPasswordExpiresAt, f.now() + hours72);
  assert.equal((await f.login({ ...credentials, password: reset.data.tempPassword })).status, 200);
});
