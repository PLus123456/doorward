import { randomBytes, randomUUID } from 'node:crypto';
import { ApiError } from './errors.mjs';
import {
  createRecoveryCodes, dummyPasswordHash, findRecoveryCode, hashPassword, randomToken,
  recoveryCodeHash, sha256, totpSetup, verifyPassword, verifyTotp,
} from './identity-crypto.mjs';
import { createSettingsRoutes, expiresAt, sessionIsLive, settingsOf } from './identity-settings.mjs';

const minute = 60_000;
const challengeMs = 5 * minute;
const enrollmentMs = 10 * minute;
const maxFailureRecords = 8192;
const roles = new Set(['admin', 'operator', 'viewer']);
const sessionCookie = 'amt_session';
const challengeCookie = 'amt_login';

const unauthenticated = () => new ApiError(401, 'unauthenticated', '登录过期了，请重新登录。');
const badCredentials = () => new ApiError(401, 'bad_credentials', '用户名或密码不对。');
const badCode = () => new ApiError(401, 'bad_code', '验证码不对。');
const notFound = () => new ApiError(404, 'not_found', '没有找到这条记录。');

function validation(fields) {
  return new ApiError(422, 'validation', '请检查输入。', { fields });
}

function normalizeUsername(value) {
  if (typeof value !== 'string') return '';
  const normalized = value.trim().toLowerCase();
  return /^[a-z0-9]{3,32}$/.test(normalized) ? normalized : '';
}

function validateUserInput(body, creating) {
  const input = {};
  const fields = {};
  if (creating) {
    input.username = normalizeUsername(body.username);
    if (!input.username || body.username !== input.username) fields.username = '请输入 3 到 32 位小写字母或数字。';
  }
  if (creating || Object.hasOwn(body, 'displayName')) {
    input.displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    if (!input.displayName || input.displayName.length > 80) fields.displayName = '请输入 1 到 80 字的显示名。';
  }
  if (creating || Object.hasOwn(body, 'role')) {
    input.role = body.role;
    if (!roles.has(input.role)) fields.role = '请选择一个角色。';
  }
  if (!creating && Object.hasOwn(body, 'disabled')) {
    input.disabled = body.disabled;
    if (typeof input.disabled !== 'boolean') fields.disabled = '请选择账号是否停用。';
  }
  if (Object.keys(fields).length) throw validation(fields);
  return input;
}

function validPasswordInput(value) {
  return typeof value === 'string' && Buffer.byteLength(value) <= 1024;
}

function assertStrongPassword(password, username) {
  if (!validPasswordInput(password) || [...password].length < 10 || password.toLowerCase() === username) {
    throw new ApiError(422, 'weak_password', '密码至少 10 位，不能和用户名一样，且不能超过 1024 字节。');
  }
}

function asUser(user) {
  return {
    id: user.id, username: user.username, displayName: user.displayName, role: user.role,
    disabled: user.disabled, totpEnabled: Boolean(user.totp),
    lastLoginAt: user.lastLoginAt, createdAt: user.createdAt,
  };
}

function asMe(user, settings) {
  return {
    id: user.id, username: user.username, displayName: user.displayName, role: user.role,
    totpEnabled: Boolean(user.totp), mustChangePassword: user.mustChangePassword,
    mustEnrollTotp: settings.requireTotp && !user.totp,
  };
}

function sessionBinding(state, session, time) {
  if (!session) return null;
  const settings = settingsOf(state);
  if (!sessionIsLive(session, settings, time)) return null;
  const user = state.users.find(entry => entry.id === session.userId);
  if (!user || user.disabled) return null;
  return { user, settings, session };
}

function publicBinding({ user, settings, session }) {
  return {
    user: asMe(user, settings),
    session: {
      id: session.id, csrfToken: session.csrfToken, createdAt: session.createdAt,
      lastSeenAt: session.lastSeenAt, authenticatedAt: session.authenticatedAt,
      expiresAt: expiresAt(session, settings),
    },
  };
}

function cookieName(ctx, name) {
  return ctx.https ? `__Host-${name}` : name;
}

function presentedHash(ctx, name) {
  const label = cookieName(ctx, name);
  const headers = ctx.req.headers.cookie;
  if (typeof headers !== 'string') return null;
  const matching = headers.split(';').map(part => part.trim()).filter(part => part.startsWith(`${label}=`));
  if (matching.length !== 1) return null;
  const token = matching[0].slice(label.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? sha256(token) : null;
}

function setCookie(ctx, name, token, age) {
  const existing = ctx.res.getHeader('Set-Cookie') ?? [];
  const fields = [`${cookieName(ctx, name)}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${age}`];
  if (ctx.https) fields.push('Secure');
  ctx.res.setHeader('Set-Cookie', [].concat(existing, fields.join('; ')));
}

function clearCookie(ctx, name) {
  setCookie(ctx, name, '', 0);
}

function createSession(state, user, ctx, time, previous, reauthenticated = false) {
  const settings = settingsOf(state);
  const token = randomToken();
  const userAgent = ctx.req.headers['user-agent'];
  const session = {
    id: randomUUID(), userId: user.id, tokenHash: sha256(token),
    csrfToken: previous?.csrfToken ?? randomToken(), createdAt: previous?.createdAt ?? time,
    lastSeenAt: time, authenticatedAt: reauthenticated ? time : previous?.authenticatedAt ?? time,
    ip: ctx.ip, userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 256) : '',
  };
  state.sessions = state.sessions.filter(entry => sessionIsLive(entry, settings, time));
  state.sessions.push(session);
  return { token, age: Math.ceil((expiresAt(session, settings) - time) / 1000), session };
}

function invalidateUser(state, id) {
  state.sessions = state.sessions.filter(entry => entry.userId !== id);
  state.challenges = state.challenges.filter(entry => entry.userId !== id);
}

function loginKeys(username, ip) {
  const keys = [`ip:${sha256(ip)}`];
  if (username) keys.push(`user:${sha256(username)}`);
  return keys;
}

function remainingLock(state, keys, time) {
  return Math.max(0, ...keys.map(key => Math.ceil(((state.limits[key]?.lockedUntil ?? 0) - time) / 1000)));
}

function recordFailure(state, keys, time) {
  for (const [key, entry] of Object.entries(state.limits)) {
    if (entry.expiresAt <= time) delete state.limits[key];
  }
  const records = Object.keys(state.limits).length + keys.filter(key => !state.limits[key]).length;
  if (records > maxFailureRecords) return null;
  const settings = settingsOf(state);
  const expires = time + settings.lockoutMin * minute;
  for (const key of keys) {
    const count = (state.limits[key]?.count ?? 0) + 1;
    state.limits[key] = { count, expiresAt: expires, lockedUntil: count >= settings.maxLoginFailures ? expires : 0 };
  }
  return remainingLock(state, keys, time);
}

function clearFailures(state, keys) {
  for (const key of keys) delete state.limits[key];
}

function lockedError(seconds) {
  const minutes = Math.floor(seconds / 60);
  return new ApiError(429, 'locked', `输错太多次，${minutes} 分 ${seconds % 60} 秒后再试。`, { retryAfterSec: seconds });
}

function usernameTaken(state, username) {
  return state.users.some(user => user.username === username) || state.retiredUsernames?.includes(username);
}

function newUser(input, passwordHash, time, temporary) {
  return {
    id: randomUUID(), ...input, passwordHash, mustChangePassword: temporary,
    disabled: false, createdAt: new Date(time).toISOString(), lastLoginAt: null, totp: null,
  };
}

function userById(state, id) {
  const user = state.users.find(entry => entry.id === id);
  if (!user) throw notFound();
  return user;
}

function guardAdminChange(state, actor, target) {
  if (target.role === 'admin' && !target.disabled &&
      !state.users.some(user => user.id !== target.id && user.role === 'admin' && !user.disabled)) {
    throw new ApiError(409, 'last_admin', '至少需要保留一个正常的管理员账号。');
  }
  guardAgainstSelf(actor, target);
}

function guardAgainstSelf(actor, target) {
  if (actor.id === target.id) throw new ApiError(409, 'self_forbidden', '不能对自己的账号执行此操作。');
}

export function requireRecentAuthentication(ctx, time = Date.now()) {
  if (!Number.isFinite(ctx.session?.authenticatedAt) || ctx.session.authenticatedAt + 5 * minute <= time) {
    throw new ApiError(403, 'reauth_required', '请重新登录后再执行此操作。');
  }
}

export async function createFirstAdmin(runtime, { username, displayName = username, password }) {
  const input = validateUserInput({ username, displayName, role: 'admin' }, true);
  assertStrongPassword(password, input.username);
  const alreadyConfigured = () => new ApiError(409, 'duplicate', '已创建过首个管理员。');
  if (runtime.store.state.users.length || usernameTaken(runtime.store.state, input.username)) throw alreadyConfigured();
  const passwordHash = await hashPassword(password);
  const user = runtime.store.update(state => {
    if (state.users.length || usernameTaken(state, input.username)) throw alreadyConfigured();
    const admin = newUser(input, passwordHash, (runtime.now ?? Date.now)(), false);
    state.users.push(admin);
    return asUser(admin);
  });
  runtime.audit?.record({
    type: 'user.create', user: user.username, ip: '本机', ok: true,
    summary: '通过命令行创建首个管理员', details: { username: user.username },
  });
  return user;
}

export function createIdentity(runtime) {
  const { store } = runtime;
  const now = runtime.now ?? Date.now;
  const dummyHash = dummyPasswordHash();
  let passwordWork = 0;

  async function derive(operation, ...args) {
    if (passwordWork >= 2) {
      throw new ApiError(429, 'rate_limited', '请求太频繁，请稍后再试。', { retryAfterSec: 1 });
    }
    passwordWork++;
    try {
      return await operation(...args);
    } finally {
      passwordWork--;
    }
  }

  function bindingById(state, id, time) {
    return sessionBinding(state, state.sessions.find(entry => entry.id === id), time);
  }

  function validateSession(id) {
    const binding = bindingById(store.state, id, now());
    return binding ? publicBinding(binding) : null;
  }

  function authenticate(ctx) {
    ctx.user = null;
    ctx.session = null;
    const hash = presentedHash(ctx, sessionCookie);
    if (!hash) return;
    const time = now();
    const binding = sessionBinding(store.state, store.state.sessions.find(entry => entry.tokenHash === hash), time);
    if (!binding) return;
    if (binding.session.lastSeenAt < time) {
      const session = store.update(state => {
        const record = state.sessions.find(entry => entry.id === binding.session.id);
        record.lastSeenAt = time;
        return record;
      });
      binding.session = session;
    }
    Object.assign(ctx, publicBinding(binding));
  }

  function requireActor(ctx, state = store.state, admin = false) {
    const binding = bindingById(state, ctx.session?.id, now());
    if (!binding) throw unauthenticated();
    if (admin) {
      const me = asMe(binding.user, binding.settings);
      if (me.mustChangePassword || me.mustEnrollTotp) {
        throw new ApiError(403, 'setup_required', '请先完成首次设置。');
      }
      if (me.role !== 'admin') throw new ApiError(403, 'forbidden', '你的账号没有这个权限。');
    }
    return binding;
  }

  function auditLogin(ctx, type, summary, phase, user = null) {
    if (phase.startsWith('account.')) user = ctx.user?.username ?? null;
    runtime.audit.record({ type, user, ip: ctx.ip, summary, ok: type === 'login.ok', details: { phase } });
  }

  function checkLoginLock(ctx, keys, time, phase) {
    const retry = remainingLock(store.state, keys, time);
    if (!retry) return;
    auditLogin(ctx, 'login.locked', '锁定期间尝试认证', phase);
    throw lockedError(retry);
  }

  function failLogin(ctx, keys, time, phase, error) {
    const retry = store.update(state => recordFailure(state, keys, time));
    auditLogin(ctx, 'login.fail', '认证失败', phase);
    if (retry === null) throw new ApiError(429, 'rate_limited', '请求太频繁，请稍后再试。', { retryAfterSec: 60 });
    if (retry) {
      auditLogin(ctx, 'login.locked', '连续认证失败，已锁定', phase);
      throw lockedError(retry);
    }
    throw error;
  }

  function discardPresentedSession(state, ctx) {
    const oldHash = presentedHash(ctx, sessionCookie);
    const old = state.sessions.find(entry => entry.tokenHash === oldHash);
    if (old) state.sessions = state.sessions.filter(entry => entry.id !== old.id);
    return old?.id;
  }

  function rememberLogin(state, user, keys, time, ctx) {
    clearFailures(state, keys);
    user.lastLoginAt = new Date(time).toISOString();
    return createSession(state, user, ctx, time);
  }

  function finishLogin(ctx, user, session, phase, oldSessionId) {
    if (oldSessionId) runtime.active?.revokeSession(oldSessionId);
    auditLogin(ctx, 'login.ok', '登录成功', phase, user.username);
    clearCookie(ctx, challengeCookie);
    setCookie(ctx, sessionCookie, session.token, session.age);
    ctx.send(200, { next: 'done' });
  }

  async function login(ctx) {
    const username = normalizeUsername(ctx.body.username);
    const keys = loginKeys(username, ctx.ip);
    checkLoginLock(ctx, keys, now(), 'password');
    const candidate = store.state.users.find(entry => entry.username === username && !entry.disabled);
    const validInput = validPasswordInput(ctx.body.password);
    const matches = await derive(verifyPassword, validInput ? ctx.body.password : '', candidate?.passwordHash ?? dummyHash);
    const time = now();
    checkLoginLock(ctx, keys, time, 'password');
    const current = store.state.users.find(entry => entry.id === candidate?.id && !entry.disabled);
    if (!validInput || !matches || !current || current.passwordHash.digest !== candidate.passwordHash.digest) {
      failLogin(ctx, keys, time, 'password', badCredentials());
    }
    const result = store.update(state => {
      const user = userById(state, current.id);
      const oldSessionId = discardPresentedSession(state, ctx);
      const oldChallenge = presentedHash(ctx, challengeCookie);
      state.challenges = state.challenges.filter(entry => entry.expiresAt > time && entry.tokenHash !== oldChallenge);
      if (!user.totp) return { session: rememberLogin(state, user, keys, time, ctx), oldSessionId };
      const token = randomToken();
      const currentChallenges = state.challenges.filter(entry => entry.userId === user.id);
      if (currentChallenges.length >= 16) {
        state.challenges = state.challenges.filter(entry => entry !== currentChallenges[0]);
      }
      state.challenges.push({ tokenHash: sha256(token), userId: user.id, ip: ctx.ip, expiresAt: time + challengeMs });
      return { token, oldSessionId };
    });
    if (result.session) {
      finishLogin(ctx, current, result.session, 'password', result.oldSessionId);
      return;
    }
    if (result.oldSessionId) runtime.active?.revokeSession(result.oldSessionId);
    clearCookie(ctx, sessionCookie);
    setCookie(ctx, challengeCookie, result.token, challengeMs / 1000);
    ctx.send(200, { next: 'totp' });
  }

  function totpLogin(ctx) {
    const time = now();
    const hash = presentedHash(ctx, challengeCookie);
    const challenge = store.state.challenges.find(entry => entry.tokenHash === hash && entry.ip === ctx.ip && entry.expiresAt > time);
    const user = store.state.users.find(entry => entry.id === challenge?.userId && !entry.disabled);
    const keys = loginKeys(user?.username, ctx.ip);
    const phase = Object.hasOwn(ctx.body, 'recoveryCode') ? 'recovery' : 'totp';
    checkLoginLock(ctx, keys, time, phase);
    let counter = null;
    let recovery = -1;
    if (user?.totp && !(Object.hasOwn(ctx.body, 'code') && Object.hasOwn(ctx.body, 'recoveryCode'))) {
      if (phase === 'recovery') {
        recovery = findRecoveryCode(user.totp.recoveryHashes, ctx.body.recoveryCode);
      } else {
        const secret = store.unseal(user.totp.envelope, `totp:${user.id}`);
        counter = verifyTotp(secret, ctx.body.code, time, user.totp.lastUsed);
      }
    }
    if (counter === null && recovery < 0) failLogin(ctx, keys, time, phase, badCode());
    const result = store.update(state => {
      const mutable = userById(state, user.id);
      if (counter !== null) mutable.totp.lastUsed = counter;
      if (recovery >= 0) mutable.totp.recoveryHashes.splice(recovery, 1);
      state.challenges = state.challenges.filter(entry => entry.tokenHash !== hash);
      const oldSessionId = discardPresentedSession(state, ctx);
      return { session: rememberLogin(state, mutable, keys, time, ctx), oldSessionId };
    });
    finishLogin(ctx, user, result.session, phase, result.oldSessionId);
  }

  function logout(ctx) {
    const { session } = requireActor(ctx);
    const challenge = presentedHash(ctx, challengeCookie);
    store.update(state => {
      state.sessions = state.sessions.filter(entry => entry.id !== session.id);
      state.challenges = state.challenges.filter(entry => entry.tokenHash !== challenge);
    });
    runtime.active?.revokeSession(session.id);
    ctx.audit('logout', '退出登录');
    clearCookie(ctx, sessionCookie);
    clearCookie(ctx, challengeCookie);
    ctx.send(204);
  }

  function getSession(ctx) {
    const { user, session, settings } = requireActor(ctx);
    ctx.send(200, {
      user: asMe(user, settings), csrfToken: session.csrfToken,
      idleTimeoutSec: settings.idleTimeoutMin * 60,
      expiresAt: new Date(expiresAt(session, settings)).toISOString(),
      server: { version: runtime.version, https: ctx.https },
    });
  }

  function listSessions(ctx) {
    const { user, session, settings } = requireActor(ctx);
    const time = now();
    const entries = store.state.sessions.filter(entry => entry.userId === user.id && sessionIsLive(entry, settings, time));
    entries.sort((one, next) => next.lastSeenAt - one.lastSeenAt);
    ctx.send(200, entries.map(entry => ({
      id: entry.id, createdAt: new Date(entry.createdAt).toISOString(), lastSeenAt: new Date(entry.lastSeenAt).toISOString(),
      ip: entry.ip, userAgent: entry.userAgent, current: entry.id === session.id,
    })));
  }

  function deleteSession(ctx, id) {
    const { user, session, settings } = requireActor(ctx);
    const time = now();
    store.update(state => {
      const target = state.sessions.find(entry => entry.id === id && entry.userId === user.id);
      if (!target || !sessionIsLive(target, settings, time)) throw notFound();
      state.sessions = state.sessions.filter(entry => entry.id !== id);
    });
    runtime.active?.revokeSession(id);
    ctx.audit('logout', '退出登录会话');
    if (id === session.id) clearCookie(ctx, sessionCookie);
    ctx.send(204);
  }

  async function verifyAccountPassword(ctx, password, phase) {
    const { user } = requireActor(ctx);
    const keys = loginKeys(user.username, ctx.ip);
    checkLoginLock(ctx, keys, now(), phase);
    const valid = validPasswordInput(password);
    const matches = await derive(verifyPassword, valid ? password : '', user.passwordHash);
    requireActor(ctx);
    checkLoginLock(ctx, keys, now(), phase);
    if (!valid || !matches) failLogin(ctx, keys, now(), phase, badCredentials());
    return keys;
  }

  function rotateSession(ctx, update, type, summary, reauthenticated) {
    const time = now();
    const replacement = store.update(state => {
      const { user, session, settings } = requireActor(ctx, state);
      update(state, user, session, settings);
      invalidateUser(state, user.id);
      return createSession(state, user, ctx, time, session, reauthenticated);
    });
    runtime.active?.revokeUser(ctx.user.id);
    ctx.audit(type, summary);
    clearCookie(ctx, challengeCookie);
    setCookie(ctx, sessionCookie, replacement.token, replacement.age);
  }

  async function changePassword(ctx) {
    const { user } = requireActor(ctx);
    assertStrongPassword(ctx.body.next, user.username);
    if (ctx.body.current === ctx.body.next) throw new ApiError(422, 'weak_password', '新密码不能和当前密码一样。');
    const keys = await verifyAccountPassword(ctx, ctx.body.current, 'account.password');
    const passwordHash = await derive(hashPassword, ctx.body.next);
    checkLoginLock(ctx, keys, now(), 'account.password');
    rotateSession(ctx, (state, mutable) => {
      mutable.passwordHash = passwordHash;
      mutable.mustChangePassword = false;
      clearFailures(state, keys);
    }, 'account.password', '修改密码', true);
    ctx.send(204);
  }

  function beginEnrollment(ctx) {
    const time = now();
    const { user, session } = requireActor(ctx);
    if (user.totp) throw new ApiError(409, 'not_available', '两步验证已经开启。');
    const aad = `totp-enrollment:${user.id}:${session.id}`;
    let secret;
    if (session.enrollment?.expiresAt > time) {
      secret = store.unseal(session.enrollment.envelope, aad);
    } else {
      secret = randomBytes(20);
      store.update(state => {
        const binding = requireActor(ctx, state);
        binding.session.enrollment = { envelope: store.seal(secret, aad), expiresAt: time + enrollmentMs };
      });
    }
    ctx.send(200, totpSetup(user.username, secret));
  }

  function enableTotp(ctx) {
    const time = now();
    const { user, session } = requireActor(ctx);
    if (user.totp) throw new ApiError(409, 'not_available', '两步验证已经开启。');
    if (!session.enrollment || session.enrollment.expiresAt <= time) throw badCode();
    const secret = store.unseal(session.enrollment.envelope, `totp-enrollment:${user.id}:${session.id}`);
    const keys = loginKeys(user.username, ctx.ip);
    checkLoginLock(ctx, keys, time, 'account.totp');
    const counter = verifyTotp(secret, ctx.body.code, time);
    if (counter === null) failLogin(ctx, keys, time, 'account.totp', badCode());
    const recoveryCodes = createRecoveryCodes();
    rotateSession(ctx, (state, mutable) => {
      mutable.totp = { envelope: store.seal(secret, `totp:${mutable.id}`), lastUsed: counter, recoveryHashes: recoveryCodes.map(recoveryCodeHash) };
      clearFailures(state, keys);
    }, 'account.totp', '开启两步验证', false);
    ctx.send(200, { recoveryCodes });
  }

  async function disableTotp(ctx) {
    const mustKeepTotp = () => new ApiError(409, 'totp_required', '系统要求开启两步验证。');
    if (requireActor(ctx).settings.requireTotp) throw mustKeepTotp();
    const keys = await verifyAccountPassword(ctx, ctx.body.password, 'account.totp');
    const { user, settings } = requireActor(ctx);
    if (settings.requireTotp) throw mustKeepTotp();
    if (!user.totp) throw new ApiError(409, 'not_available', '两步验证尚未开启。');
    const secret = store.unseal(user.totp.envelope, `totp:${user.id}`);
    const time = now();
    if (verifyTotp(secret, ctx.body.code, time, user.totp.lastUsed) === null) {
      failLogin(ctx, keys, time, 'account.totp', badCode());
    }
    rotateSession(ctx, (state, mutable) => {
      mutable.totp = null;
      clearFailures(state, keys);
    }, 'account.totp', '关闭两步验证', true);
    ctx.send(204);
  }

  function listUsers(ctx) {
    requireActor(ctx, store.state, true);
    ctx.send(200, store.state.users.map(asUser));
  }

  function requireManagement(ctx, state = store.state) {
    const { user } = requireActor(ctx, state, true);
    requireRecentAuthentication(ctx, now());
    return user;
  }

  async function createUser(ctx) {
    requireManagement(ctx);
    const input = validateUserInput(ctx.body, true);
    const duplicate = () => new ApiError(409, 'duplicate', '这个用户名已经使用过。');
    if (usernameTaken(store.state, input.username)) throw duplicate();
    const tempPassword = randomToken();
    const passwordHash = await derive(hashPassword, tempPassword);
    const user = store.update(state => {
      requireManagement(ctx, state);
      if (usernameTaken(state, input.username)) throw duplicate();
      const created = newUser(input, passwordHash, now(), true);
      state.users.push(created);
      return asUser(created);
    });
    ctx.audit('user.create', '添加用户', true, { username: user.username, role: user.role });
    ctx.send(201, { user, tempPassword });
  }

  function updateUser(ctx, id) {
    const actor = requireManagement(ctx);
    const input = validateUserInput(ctx.body, false);
    const result = store.update(state => {
      const user = userById(state, id);
      const roleChanged = input.role !== undefined && input.role !== user.role;
      const disabledChanged = input.disabled !== undefined && input.disabled !== user.disabled;
      if (roleChanged || disabledChanged) guardAdminChange(state, actor, user);
      Object.assign(user, input);
      if (roleChanged || disabledChanged) invalidateUser(state, id);
      return { user: asUser(user), revoked: roleChanged || disabledChanged };
    });
    if (result.revoked) runtime.active?.revokeUser(id);
    ctx.audit('user.update', '修改用户', true, { username: result.user.username, role: result.user.role, disabled: result.user.disabled });
    ctx.send(200, result.user);
  }

  async function resetPassword(ctx, id) {
    const actor = requireManagement(ctx);
    guardAgainstSelf(actor, userById(store.state, id));
    const tempPassword = randomToken();
    const passwordHash = await derive(hashPassword, tempPassword);
    const username = store.update(state => {
      requireManagement(ctx, state);
      const user = userById(state, id);
      user.passwordHash = passwordHash;
      user.mustChangePassword = true;
      invalidateUser(state, id);
      return user.username;
    });
    runtime.active?.revokeUser(id);
    ctx.audit('user.update', '重置用户密码', true, { username });
    ctx.send(200, { tempPassword });
  }

  function resetTotp(ctx, id) {
    const actor = requireManagement(ctx);
    const username = store.update(state => {
      const user = userById(state, id);
      guardAgainstSelf(actor, user);
      user.totp = null;
      invalidateUser(state, id);
      return user.username;
    });
    runtime.active?.revokeUser(id);
    ctx.audit('user.update', '重置用户的两步验证', true, { username });
    ctx.send(204);
  }

  function deleteUser(ctx, id) {
    const actor = requireManagement(ctx);
    const username = store.update(state => {
      const user = userById(state, id);
      guardAdminChange(state, actor, user);
      state.users = state.users.filter(entry => entry.id !== id);
      state.retiredUsernames ??= [];
      state.retiredUsernames.push(user.username);
      invalidateUser(state, id);
      return user.username;
    });
    runtime.active?.revokeUser(id);
    ctx.audit('user.delete', '删除用户', true, { username });
    ctx.send(204);
  }

  const routes = {
    'POST /api/auth/login': login,
    'POST /api/auth/totp': totpLogin,
    'POST /api/auth/logout': logout,
    'GET /api/session': getSession,
    'GET /api/account/sessions': listSessions,
    'POST /api/account/password': changePassword,
    'POST /api/account/totp/setup': beginEnrollment,
    'POST /api/account/totp/enable': enableTotp,
    'POST /api/account/totp/disable': disableTotp,
    'GET /api/users': listUsers,
    'POST /api/users': createUser,
    ...createSettingsRoutes(runtime, ctx => requireActor(ctx, store.state, true)),
  };

  const userRoutes = {
    'PATCH': updateUser,
    'DELETE': deleteUser,
    'POST/reset-password': resetPassword,
    'POST/reset-totp': resetTotp,
  };

  async function handle(ctx) {
    const route = routes[`${ctx.method} ${ctx.path}`];
    if (route) {
      await route(ctx);
      return true;
    }
    const sessionMatch = /^\/api\/account\/sessions\/([^/]+)$/.exec(ctx.path);
    if (sessionMatch && ctx.method === 'DELETE') {
      deleteSession(ctx, sessionMatch[1]);
      return true;
    }
    const userMatch = /^\/api\/users\/([^/]+)(\/(?:reset-password|reset-totp))?$/.exec(ctx.path);
    const userRoute = userMatch && userRoutes[`${ctx.method}${userMatch[2] ?? ''}`];
    if (userRoute) {
      await userRoute(ctx, userMatch[1]);
      return true;
    }
    return false;
  }

  return { authenticate, handle, validateSession };
}
