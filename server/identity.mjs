import { randomBytes, randomUUID } from 'node:crypto';
import { auditStateChange } from './audit-operation.mjs';
import { ApiError } from './errors.mjs';
import {
  createRecoveryCodes, dummyPasswordHash, findRecoveryCode, hashPassword, randomToken,
  recoveryCodeHash, sha256, totpSetup, verifyPassword, verifyTotp,
} from './identity-crypto.mjs';
import { createSettingsRoutes, expiresAt, settingsOf } from './identity-settings.mjs';
import { logOperationalEvent } from './ops-log.mjs';

const minute = 60_000;
const challengeMs = 5 * minute;
const maxPendingChallengesPerAccount = 16;
const maxPendingChallengesPerSource = 2;
const maxChallengeStartsPerSource = 8;
const maxChallengeBuckets = 1024;
const enrollmentMs = 10 * minute;
const maxEnrollmentStarts = 4;
const maxEnrollmentAccounts = 1024;
const tempPasswordMs = 72 * 60 * minute;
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

export function normalizeUsername(value) {
  if (typeof value !== 'string') return '';
  const normalized = value.trim().toLowerCase();
  return /^[a-z0-9]{3,32}$/.test(normalized) ? normalized : '';
}

export function validateUserInput(body, creating) {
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

export function assertStrongPassword(password, username) {
  if (!validPasswordInput(password) || [...password].length < 10 || password.toLowerCase() === username) {
    throw new ApiError(422, 'weak_password', '密码至少 10 位，不能和用户名一样，且不能超过 1024 字节。');
  }
}

export function asUser(user) {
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

export function invalidateUser(state, id) {
  state.sessions = state.sessions.filter(entry => entry.userId !== id);
  state.challenges = state.challenges.filter(entry => entry.userId !== id);
}

function loginKeys(username, ip) {
  const source = sha256(ip);
  const keys = [`ip:${source}`];
  if (username) keys.push(`account:${sha256(username)}:${source}`);
  return keys;
}

function accountLimitKeys(limits, username, source) {
  const account = sha256(username);
  const prefix = `account:${account}:`;
  const sourceHash = source ? sha256(source) : null;
  const removed = new Set();
  for (const key of Object.keys(limits)) {
    if (!key.startsWith(prefix)) continue;
    const address = key.slice(prefix.length);
    if (sourceHash && address !== sourceHash) continue;
    removed.add(key);
    if (Object.hasOwn(limits, `ip:${address}`)) removed.add(`ip:${address}`);
  }
  if (sourceHash && Object.hasOwn(limits, `ip:${sourceHash}`)) removed.add(`ip:${sourceHash}`);
  if (Object.hasOwn(limits, `user:${account}`)) removed.add(`user:${account}`);
  return removed;
}

export function clearAccountLoginLimits(state, username, source) {
  const keys = accountLimitKeys(state.limits, username, source);
  clearFailures(state, keys);
  return keys.size;
}

function remainingLock(limits, keys, time) {
  return Math.max(0, ...keys.map(key => Math.ceil(((limits[key]?.lockedUntil ?? 0) - time) / 1000)));
}

function challengeSlotAvailableAt(challenges, limit) {
  if (challenges.length < limit) return 0;
  const expiries = challenges.map(challenge => challenge.expiresAt).sort((a, b) => a - b);
  return expiries[expiries.length - limit];
}

function liveFailureEntry(key, entry, time) {
  return !key.startsWith('user:') && entry?.expiresAt > time;
}

function failureTableFull(limits, keys, time) {
  const rows = Object.entries(limits);
  if (rows.length + keys.length < maxFailureRecords) return false;
  const occupied = rows.filter(([key, entry]) => liveFailureEntry(key, entry, time)).length;
  if (occupied >= maxFailureRecords) return true;
  const additional = keys.filter(key => !liveFailureEntry(key, limits[key], time)).length;
  return occupied + additional > maxFailureRecords;
}

function clearFailures(state, keys) {
  for (const key of keys) delete state.limits[key];
}

function lockedError(seconds) {
  const minutes = Math.floor(seconds / 60);
  return new ApiError(429, 'locked', `输错太多次，${minutes} 分 ${seconds % 60} 秒后再试。`, { retryAfterSec: seconds });
}

export function usernameTaken(state, username) {
  return state.users.some(user => user.username === username) || state.retiredUsernames?.includes(username);
}

export function newUser(input, passwordHash, time, temporary = false) {
  return {
    id: randomUUID(), ...input, passwordHash, mustChangePassword: temporary,
    tempPasswordExpiresAt: temporary ? time + tempPasswordMs : null,
    disabled: false, createdAt: new Date(time).toISOString(), lastLoginAt: null, totp: null,
  };
}

function temporaryPasswordExpired(user, time) {
  if (!user.mustChangePassword) return false;
  // 旧状态没有签发时间，按账号创建时间保守估算。
  const deadline = user.tempPasswordExpiresAt ?? Date.parse(user.createdAt) + tempPasswordMs;
  return !Number.isFinite(deadline) || deadline <= time;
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
    throw new ApiError(403, 'reauth_required', '这一步要再验证一次身份。');
  }
}

export async function createFirstAdmin(runtime, { username, displayName = username, password }) {
  const input = validateUserInput({ username, displayName, role: 'admin' }, true);
  assertStrongPassword(password, input.username);
  const alreadyConfigured = () => new ApiError(409, 'duplicate', '已创建过首个管理员。');
  const { store, audit } = runtime;
  const checkAvailable = () => {
    if (store.state.users.length || usernameTaken(store.state, input.username)) throw alreadyConfigured();
  };
  checkAvailable();
  const passwordHash = await hashPassword(password);
  checkAvailable();
  const admin = newUser(input, passwordHash, (runtime.now ?? Date.now)(), false);
  const writeAudit = (type, summary, ok, details) => audit.record({
    type, summary, ok, details, uid: admin.id, user: admin.username, ip: '本机',
  });
  auditStateChange(writeAudit, {
    type: 'user.create', summary: '通过命令行创建首个管理员', details: { username: admin.username },
  }, () => store.update(state => { state.users.push(admin); }));
  return asUser(admin);
}

export function createIdentity(runtime) {
  const { store } = runtime;
  const now = runtime.now ?? Date.now;
  const dummyHash = dummyPasswordHash();
  const recentActivity = new Map();
  const mediaHolds = new Map();
  const pendingFailures = new Map();
  const challengeStarts = new Map();
  let challengeWindowEndsAt = -Infinity;
  const enrollmentStarts = new Map();
  let enrollmentWindowEndsAt = -Infinity;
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

  function recentAt(session) {
    return Math.max(session.lastSeenAt, recentActivity.get(session.id) ?? 0);
  }

  function idleExpiresAt(session, settings) {
    return mediaHolds.has(session.id) ? null : recentAt(session) + settings.idleTimeoutMin * minute;
  }

  function sessionIsLive(session, settings, time) {
    const idleDeadline = idleExpiresAt(session, settings);
    return expiresAt(session, settings) > time && (idleDeadline === null || idleDeadline > time);
  }

  function sessionBinding(state, session, time) {
    if (!session) return null;
    const settings = settingsOf(state);
    if (!sessionIsLive(session, settings, time)) return null;
    const user = state.users.find(entry => entry.id === session.userId);
    if (!user || user.disabled) return null;
    return { user, settings, session };
  }

  function publicBinding({ user, settings, session }, time) {
    return {
      user: asMe(user, settings),
      session: {
        id: session.id, csrfToken: session.csrfToken, createdAt: session.createdAt,
        lastSeenAt: mediaHolds.has(session.id) ? time : recentAt(session), authenticatedAt: session.authenticatedAt,
        expiresAt: expiresAt(session, settings), idleExpiresAt: idleExpiresAt(session, settings),
      },
    };
  }

  function createSession(state, user, ctx, time, previous) {
    const settings = settingsOf(state);
    const token = randomToken();
    const userAgent = ctx.req.headers['user-agent'];
    const session = {
      id: randomUUID(), userId: user.id, tokenHash: sha256(token),
      csrfToken: previous?.csrfToken ?? randomToken(), createdAt: previous?.createdAt ?? time,
      lastSeenAt: time, authenticatedAt: previous?.authenticatedAt ?? time,
      ip: ctx.ip, userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 256) : '',
    };
    state.sessions = state.sessions.filter(entry => sessionIsLive(entry, settings, time));
    state.sessions.push(session);
    return { token, age: Math.ceil((expiresAt(session, settings) - time) / 1000) };
  }

  function bindingById(state, id, time) {
    return sessionBinding(state, state.sessions.find(entry => entry.id === id), time);
  }

  function validateSession(id) {
    const time = now();
    const binding = bindingById(store.state, id, time);
    return binding ? publicBinding(binding, time) : null;
  }

  function authenticate(ctx) {
    ctx.user = null;
    ctx.session = null;
    const hash = presentedHash(ctx, sessionCookie);
    if (!hash) return;
    const time = now();
    const binding = sessionBinding(store.state, store.state.sessions.find(entry => entry.tokenHash === hash), time);
    if (!binding) return;
    Object.assign(ctx, publicBinding(binding, time));
  }

  function touchSession(id) {
    const time = now();
    const binding = bindingById(store.state, id, time);
    if (!binding) return false;
    if (time > recentAt(binding.session)) recentActivity.set(id, time);
    return true;
  }

  function holdMedia(id) {
    if (!touchSession(id)) return null;
    mediaHolds.set(id, (mediaHolds.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const held = mediaHolds.get(id);
      if (!held) return;
      if (held > 1) mediaHolds.set(id, held - 1);
      else {
        touchSession(id);
        mediaHolds.delete(id);
      }
    };
  }

  function limitsWithPending(state) {
    return pendingFailures.size ? { ...state.limits, ...Object.fromEntries(pendingFailures) } : state.limits;
  }

  function mergeFailures(state, keys, time) {
    for (const key of keys) {
      const value = pendingFailures.get(key);
      if (liveFailureEntry(key, value, time)) state.limits[key] = value;
      else delete state.limits[key];
    }
    for (const [key, value] of Object.entries(state.limits)) {
      if (!liveFailureEntry(key, value, time)) delete state.limits[key];
    }
  }

  function forgetFailures(keys) {
    for (const key of keys) pendingFailures.delete(key);
  }

  function flushIdentityState() {
    if (!recentActivity.size && !mediaHolds.size && !pendingFailures.size) return;
    const time = now();
    store.update(state => {
      const settings = settingsOf(state);
      for (const session of state.sessions) {
        if (expiresAt(session, settings) <= time) continue;
        session.lastSeenAt = mediaHolds.has(session.id) ? Math.max(recentAt(session), time) : recentAt(session);
      }
      if (pendingFailures.size) mergeFailures(state, pendingFailures.keys(), time);
    });
    recentActivity.clear();
    pendingFailures.clear();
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
    const row = {
      type, user: user?.username ?? null, uid: user?.id ?? null, ip: ctx.ip, summary,
      ok: type === 'login.ok', details: { phase, route: `POST ${ctx.path}` },
    };
    if (row.ok) runtime.audit.record(row);
    else if (phase.startsWith('account.')) runtime.audit.denial(row);
    else runtime.audit.anonymous(row);
  }

  function checkLoginLimit(ctx, keys, time, phase, user) {
    const limits = limitsWithPending(store.state);
    const retry = remainingLock(limits, keys, time);
    if (retry) {
      auditLogin(ctx, 'login.locked', '锁定期间尝试认证', phase, user);
      throw lockedError(retry);
    }
    if (failureTableFull(limits, keys, time)) {
      auditLogin(ctx, 'login.locked', '认证计数已满，暂时拒绝认证', phase, user);
      throw new ApiError(429, 'rate_limited', '请求太频繁，请稍后再试。', { retryAfterSec: 60 });
    }
  }

  function failLogin(ctx, keys, time, phase, error, user) {
    const state = store.state;
    const limits = limitsWithPending(state);
    const settings = settingsOf(state);
    const expiresAt = time + settings.lockoutMin * minute;
    let locked = false;
    for (const key of keys) {
      const previous = liveFailureEntry(key, limits[key], time) ? limits[key].count : 0;
      const count = previous + 1;
      const lockedUntil = count >= settings.maxLoginFailures ? expiresAt : 0;
      pendingFailures.set(key, { count, expiresAt, lockedUntil });
      if (lockedUntil) locked = true;
    }
    if (locked) {
      store.update(draft => mergeFailures(draft, keys, time));
      forgetFailures(keys);
    }
    auditLogin(ctx, 'login.fail', '认证失败', phase, user);
    if (locked) {
      auditLogin(ctx, 'login.locked', '连续认证失败，已锁定', phase, user);
      throw lockedError(Math.ceil((expiresAt - time) / 1000));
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
    auditLogin(ctx, 'login.ok', '登录成功', phase, user);
    clearCookie(ctx, challengeCookie);
    setCookie(ctx, sessionCookie, session.token, session.age);
    ctx.send(200, { next: 'done' });
  }

  function reserveChallenge(ctx, user, pending, time) {
    if (time >= challengeWindowEndsAt) {
      challengeStarts.clear();
      challengeWindowEndsAt = time + minute;
    }
    const key = `${user.id}\0${ctx.ip}`;
    const starts = challengeStarts.get(key) ?? 0;
    const sourcePending = pending.filter(challenge => challenge.ip === ctx.ip);
    let retryAt = Math.max(
      challengeSlotAvailableAt(pending, maxPendingChallengesPerAccount),
      challengeSlotAvailableAt(sourcePending, maxPendingChallengesPerSource),
    );
    if (starts >= maxChallengeStartsPerSource || (starts === 0 && challengeStarts.size >= maxChallengeBuckets)) {
      retryAt = Math.max(retryAt, challengeWindowEndsAt);
    }
    if (retryAt > time) {
      auditLogin(ctx, 'login.locked', '待验证登录达到限额', 'password', user);
      const retryAfterSec = Math.ceil((retryAt - time) / 1000);
      throw new ApiError(429, 'rate_limited', '待验证的两步登录达到限额，请稍后再试。', { retryAfterSec });
    }
    challengeStarts.set(key, starts + 1);
  }

  async function login(ctx) {
    const username = normalizeUsername(ctx.body.username);
    const keys = loginKeys(username, ctx.ip);
    const startedAt = now();
    const account = store.state.users.find(entry => entry.username === username);
    checkLoginLimit(ctx, keys, startedAt, 'password', account);
    const canLogin = account && !account.disabled && !temporaryPasswordExpired(account, startedAt);
    const validInput = validPasswordInput(ctx.body.password);
    const matches = await derive(verifyPassword, validInput ? ctx.body.password : '', canLogin ? account.passwordHash : dummyHash);
    const time = now();
    const current = store.state.users.find(entry => entry.username === username);
    checkLoginLimit(ctx, keys, time, 'password', current);
    if (!validInput || !matches || !canLogin || !current || current.id !== account.id || current.disabled ||
        temporaryPasswordExpired(current, time) || current.passwordHash.digest !== account.passwordHash.digest) {
      failLogin(ctx, keys, time, 'password', badCredentials(), current);
    }
    const oldChallenge = presentedHash(ctx, challengeCookie);
    // 只替换这个浏览器在同一来源已持有的挑战，其他有效挑战留给原浏览器完成。
    const keepChallenge = entry => entry.expiresAt > time && (entry.tokenHash !== oldChallenge || entry.ip !== ctx.ip);
    if (current.totp) {
      const pending = store.state.challenges.filter(entry => entry.userId === current.id && keepChallenge(entry));
      reserveChallenge(ctx, current, pending, time);
    }
    const result = store.update(state => {
      const user = userById(state, current.id);
      const oldSessionId = discardPresentedSession(state, ctx);
      state.challenges = state.challenges.filter(keepChallenge);
      if (!user.totp) return { session: rememberLogin(state, user, keys, time, ctx), oldSessionId };
      const token = randomToken();
      state.challenges.push({ tokenHash: sha256(token), userId: user.id, ip: ctx.ip, expiresAt: time + challengeMs });
      return { token, oldSessionId };
    });
    if (result.session) {
      forgetFailures(keys);
      finishLogin(ctx, current, result.session, 'password', result.oldSessionId);
      return;
    }
    if (result.oldSessionId) runtime.active?.revokeSession(result.oldSessionId);
    clearCookie(ctx, sessionCookie);
    setCookie(ctx, challengeCookie, result.token, challengeMs / 1000);
    ctx.send(200, { next: 'totp' });
  }

  function verifySecondFactor(user, body, time) {
    const recovery = Object.hasOwn(body, 'recoveryCode');
    if (!user?.totp || recovery === Object.hasOwn(body, 'code')) return null;
    if (recovery) {
      const index = findRecoveryCode(user.totp.recoveryHashes, body.recoveryCode);
      return index < 0 ? null : { index };
    }
    const secret = store.unseal(user.totp.envelope, `totp:${user.id}`);
    const counter = verifyTotp(secret, body.code, time, user.totp.lastUsed);
    return counter === null ? null : { counter };
  }

  function consumeFactor(user, factor) {
    if (!factor) return;
    if (factor.counter !== undefined) user.totp.lastUsed = factor.counter;
    else user.totp.recoveryHashes.splice(factor.index, 1);
  }

  function totpLogin(ctx) {
    const time = now();
    const hash = presentedHash(ctx, challengeCookie);
    const challenge = store.state.challenges.find(entry => entry.tokenHash === hash && entry.ip === ctx.ip && entry.expiresAt > time);
    const user = store.state.users.find(entry => entry.id === challenge?.userId);
    const keys = loginKeys(user?.username, ctx.ip);
    const phase = Object.hasOwn(ctx.body, 'recoveryCode') ? 'recovery' : 'totp';
    checkLoginLimit(ctx, keys, time, phase, user);
    const factor = user && !user.disabled && !temporaryPasswordExpired(user, time)
      ? verifySecondFactor(user, ctx.body, time) : null;
    if (!factor) failLogin(ctx, keys, time, phase, badCode(), user);
    const result = store.update(state => {
      const mutable = userById(state, user.id);
      consumeFactor(mutable, factor);
      state.challenges = state.challenges.filter(entry => entry.tokenHash !== hash);
      const oldSessionId = discardPresentedSession(state, ctx);
      return { session: rememberLogin(state, mutable, keys, time, ctx), oldSessionId };
    });
    forgetFailures(keys);
    finishLogin(ctx, user, result.session, phase, result.oldSessionId);
  }

  function logout(ctx) {
    const { session } = requireActor(ctx);
    const challenge = presentedHash(ctx, challengeCookie);
    auditStateChange(ctx.audit.bind(ctx), { type: 'logout', summary: '退出登录' }, () => store.update(state => {
      state.sessions = state.sessions.filter(entry => entry.id !== session.id);
      state.challenges = state.challenges.filter(entry => entry.tokenHash !== challenge);
    }), () => runtime.active?.revokeSession(session.id));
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

  function reportActivity(ctx) {
    if (!touchSession(ctx.session?.id)) throw unauthenticated();
    ctx.send(204);
  }

  function listSessions(ctx) {
    const { user, session, settings } = requireActor(ctx);
    const time = now();
    const entries = store.state.sessions.filter(entry => entry.userId === user.id && sessionIsLive(entry, settings, time));
    const seenAt = entry => mediaHolds.has(entry.id) ? time : recentAt(entry);
    entries.sort((one, next) => seenAt(next) - seenAt(one));
    ctx.send(200, entries.map(entry => ({
      id: entry.id, createdAt: new Date(entry.createdAt).toISOString(), lastSeenAt: new Date(seenAt(entry)).toISOString(),
      ip: entry.ip, userAgent: entry.userAgent, current: entry.id === session.id,
    })));
  }

  function deleteSession(ctx, id) {
    const { user, session, settings } = requireActor(ctx);
    const time = now();
    const target = store.state.sessions.find(entry => entry.id === id && entry.userId === user.id);
    if (!target || !sessionIsLive(target, settings, time)) throw notFound();
    auditStateChange(ctx.audit.bind(ctx), { type: 'logout', summary: '退出登录会话' }, () => store.update(state => {
      state.sessions = state.sessions.filter(entry => entry.id !== id);
    }), () => runtime.active?.revokeSession(id));
    if (id === session.id) clearCookie(ctx, sessionCookie);
    ctx.send(204);
  }

  async function verifyAccountPassword(ctx, password, phase) {
    const { user } = requireActor(ctx);
    const keys = loginKeys(user.username, ctx.ip);
    checkLoginLimit(ctx, keys, now(), phase, user);
    const valid = validPasswordInput(password);
    const matches = await derive(verifyPassword, valid ? password : '', user.passwordHash);
    const current = requireActor(ctx).user;
    const time = now();
    checkLoginLimit(ctx, keys, time, phase, current);
    if (!valid || !matches || current.passwordHash.digest !== user.passwordHash.digest) {
      failLogin(ctx, keys, time, phase, badCredentials(), current);
    }
    return keys;
  }

  async function reauthenticate(ctx) {
    const phase = 'account.reauth';
    const keys = await verifyAccountPassword(ctx, ctx.body.password, phase);
    const { user, settings } = requireActor(ctx);
    const time = now();
    checkLoginLimit(ctx, keys, time, phase, user);
    if (settings.requireTotp && !user.totp) throw new ApiError(403, 'setup_required', '请先完成首次设置。');
    const factor = verifySecondFactor(user, ctx.body, time);
    if (user.totp && !factor) failLogin(ctx, keys, time, phase, badCode(), user);
    auditStateChange(ctx.audit.bind(ctx), {
      type: 'login.ok', summary: '再次验证身份', details: { authPhase: phase, route: 'POST /api/account/reauth' },
    }, () => store.update(state => {
      const binding = requireActor(ctx, state);
      consumeFactor(binding.user, factor);
      binding.session.authenticatedAt = time;
      binding.session.lastSeenAt = Math.max(binding.session.lastSeenAt, time);
      clearFailures(state, keys);
    }), () => forgetFailures(keys));
    ctx.send(204);
  }

  function rotateSession(ctx, update, type, summary, keys) {
    const time = now();
    const replacement = auditStateChange(ctx.audit.bind(ctx), { type, summary }, () => store.update(state => {
      const { user, session } = requireActor(ctx, state);
      update(user);
      clearFailures(state, keys);
      invalidateUser(state, user.id);
      return createSession(state, user, ctx, time, session);
    }), () => {
      forgetFailures(keys);
      runtime.active?.revokeUser(ctx.user.id);
    });
    clearCookie(ctx, challengeCookie);
    setCookie(ctx, sessionCookie, replacement.token, replacement.age);
  }

  async function changePassword(ctx) {
    const { user } = requireActor(ctx);
    assertStrongPassword(ctx.body.next, user.username);
    if (ctx.body.current === ctx.body.next) throw new ApiError(422, 'weak_password', '新密码不能和当前密码一样。');
    const keys = await verifyAccountPassword(ctx, ctx.body.current, 'account.password');
    const passwordHash = await derive(hashPassword, ctx.body.next);
    checkLoginLimit(ctx, keys, now(), 'account.password', requireActor(ctx).user);
    rotateSession(ctx, mutable => {
      mutable.passwordHash = passwordHash;
      mutable.mustChangePassword = false;
      mutable.tempPasswordExpiresAt = null;
    }, 'account.password', '修改密码', keys);
    ctx.send(204);
  }

  function beginEnrollment(ctx) {
    const { user } = requireActor(ctx);
    if (user.totp) throw new ApiError(409, 'not_available', '两步验证已经开启。');
    const time = now();
    // 按账号限制二维码生成，多个会话共用配额。
    if (time >= enrollmentWindowEndsAt) {
      enrollmentStarts.clear();
      enrollmentWindowEndsAt = time + minute;
    }
    const starts = enrollmentStarts.get(user.id) ?? 0;
    if (starts >= maxEnrollmentStarts || (starts === 0 && enrollmentStarts.size >= maxEnrollmentAccounts)) {
      const retryAfterSec = Math.ceil((enrollmentWindowEndsAt - time) / 1000);
      throw new ApiError(429, 'rate_limited', '重开两步验证设置过于频繁，请稍后再试。', { retryAfterSec });
    }
    enrollmentStarts.set(user.id, starts + 1);

    const setup = store.update(state => {
      const { session } = requireActor(ctx, state);
      const secret = randomBytes(20);
      try {
        const response = totpSetup(user.username, secret);
        const aad = `totp-enrollment:${user.id}:${session.id}`;
        session.enrollment = { envelope: store.seal(secret, aad), expiresAt: time + enrollmentMs };
        return response;
      } finally {
        secret.fill(0);
      }
    });
    ctx.send(200, setup);
  }

  function enableTotp(ctx) {
    const time = now();
    const { user, session } = requireActor(ctx);
    if (user.totp) throw new ApiError(409, 'not_available', '两步验证已经开启。');
    if (!session.enrollment || session.enrollment.expiresAt <= time) throw badCode();
    const secret = store.unseal(session.enrollment.envelope, `totp-enrollment:${user.id}:${session.id}`);
    const keys = loginKeys(user.username, ctx.ip);
    checkLoginLimit(ctx, keys, time, 'account.totp', user);
    const counter = verifyTotp(secret, ctx.body.code, time);
    if (counter === null) failLogin(ctx, keys, time, 'account.totp', badCode(), user);
    const recoveryCodes = createRecoveryCodes();
    rotateSession(ctx, mutable => {
      mutable.totp = { envelope: store.seal(secret, `totp:${mutable.id}`), lastUsed: counter, recoveryHashes: recoveryCodes.map(recoveryCodeHash) };
    }, 'account.totp', '开启两步验证', keys);
    ctx.send(200, { recoveryCodes });
  }

  async function disableTotp(ctx) {
    const mustKeepTotp = () => new ApiError(409, 'totp_required', '系统要求开启两步验证。');
    const initial = requireActor(ctx);
    if (initial.settings.requireTotp) throw mustKeepTotp();
    requireRecentAuthentication(initial, now());
    const keys = await verifyAccountPassword(ctx, ctx.body.password, 'account.totp');
    const actor = requireActor(ctx);
    const { user, settings } = actor;
    if (settings.requireTotp) throw mustKeepTotp();
    requireRecentAuthentication(actor, now());
    if (!user.totp) throw new ApiError(409, 'not_available', '两步验证尚未开启。');
    const secret = store.unseal(user.totp.envelope, `totp:${user.id}`);
    const time = now();
    checkLoginLimit(ctx, keys, time, 'account.totp', user);
    if (verifyTotp(secret, ctx.body.code, time, user.totp.lastUsed) === null) {
      failLogin(ctx, keys, time, 'account.totp', badCode(), user);
    }
    rotateSession(ctx, mutable => {
      mutable.totp = null;
    }, 'account.totp', '关闭两步验证', keys);
    ctx.send(204);
  }

  function listUsers(ctx) {
    requireActor(ctx, store.state, true);
    ctx.send(200, store.state.users.map(asUser));
  }

  function requireManagement(ctx, state = store.state) {
    const actor = requireActor(ctx, state, true);
    requireRecentAuthentication(actor, now());
    return actor.user;
  }

  async function createUser(ctx) {
    requireManagement(ctx);
    const input = validateUserInput(ctx.body, true);
    const duplicate = () => new ApiError(409, 'duplicate', '这个用户名已经使用过。');
    if (usernameTaken(store.state, input.username)) throw duplicate();
    const tempPassword = randomToken();
    const passwordHash = await derive(hashPassword, tempPassword);
    requireManagement(ctx);
    if (usernameTaken(store.state, input.username)) throw duplicate();
    const created = newUser(input, passwordHash, now(), true);
    auditStateChange(ctx.audit.bind(ctx), {
      type: 'user.create', summary: '添加用户', details: { username: created.username, role: created.role },
    }, () => store.update(state => {
      state.users.push(created);
    }));
    ctx.send(201, { user: asUser(created), tempPassword });
  }

  function updateUser(ctx, id) {
    const actor = requireManagement(ctx);
    const input = validateUserInput(ctx.body, false);
    const previous = userById(store.state, id);
    const user = asUser({ ...previous, ...input });
    const revoked = user.role !== previous.role || user.disabled !== previous.disabled;
    if (revoked) guardAdminChange(store.state, actor, previous);
    auditStateChange(ctx.audit.bind(ctx), {
      type: 'user.update', summary: '修改用户', details: { username: user.username, role: user.role, disabled: user.disabled },
    }, () => store.update(state => {
      Object.assign(userById(state, id), input);
      if (revoked) invalidateUser(state, id);
    }), () => {
      if (revoked) runtime.active?.revokeUser(id);
    });
    ctx.send(200, user);
  }

  function changeAndRevokeAccount(ctx, type, summary, target, change) {
    const { id, username } = target;
    const keys = accountLimitKeys(limitsWithPending(store.state), username);
    auditStateChange(ctx.audit.bind(ctx), { type, summary, details: { username } }, () => store.update(state => {
      change(state, userById(state, id));
      invalidateUser(state, id);
      clearFailures(state, keys);
    }), () => {
      forgetFailures(keys);
      runtime.active?.revokeUser(id);
    });
  }

  async function resetPassword(ctx, id) {
    const actor = requireManagement(ctx);
    guardAgainstSelf(actor, userById(store.state, id));
    const tempPassword = randomToken();
    const passwordHash = await derive(hashPassword, tempPassword);
    requireManagement(ctx);
    const target = userById(store.state, id);
    changeAndRevokeAccount(ctx, 'user.update', '重置用户密码', target, (_state, user) => {
      user.passwordHash = passwordHash;
      user.mustChangePassword = true;
      user.tempPasswordExpiresAt = now() + tempPasswordMs;
    });
    ctx.send(200, { tempPassword });
  }

  function resetTotp(ctx, id) {
    const actor = requireManagement(ctx);
    const target = userById(store.state, id);
    guardAgainstSelf(actor, target);
    changeAndRevokeAccount(ctx, 'user.update', '重置用户的两步验证', target, (_state, user) => {
      user.totp = null;
    });
    ctx.send(204);
  }

  function deleteUser(ctx, id) {
    const actor = requireManagement(ctx);
    const target = userById(store.state, id);
    guardAdminChange(store.state, actor, target);
    changeAndRevokeAccount(ctx, 'user.delete', '删除用户', target, state => {
      state.users = state.users.filter(entry => entry.id !== id);
      state.retiredUsernames ??= [];
      state.retiredUsernames.push(target.username);
    });
    ctx.send(204);
  }

  const routes = {
    'POST /api/auth/login': login,
    'POST /api/auth/totp': totpLogin,
    'POST /api/auth/logout': logout,
    'GET /api/session': getSession,
    'POST /api/session/touch': reportActivity,
    'GET /api/account/sessions': listSessions,
    'POST /api/account/password': changePassword,
    'POST /api/account/reauth': reauthenticate,
    'POST /api/account/totp/setup': beginEnrollment,
    'POST /api/account/totp/enable': enableTotp,
    'POST /api/account/totp/disable': disableTotp,
    'GET /api/users': listUsers,
    'POST /api/users': createUser,
    ...createSettingsRoutes(runtime, ctx => {
      if (ctx.method === 'PATCH') requireManagement(ctx);
      else requireActor(ctx, store.state, true);
    }),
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

  let flushWarning = false;
  function saveIdentityState() {
    try {
      flushIdentityState();
      flushWarning = false;
    } catch (error) {
      if (!flushWarning) logOperationalEvent('session.activity_write_failed', { error });
      flushWarning = true;
    }
  }
  const activityTimer = setInterval(saveIdentityState, minute);
  activityTimer.unref();

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(activityTimer);
    saveIdentityState();
    recentActivity.clear();
    mediaHolds.clear();
    pendingFailures.clear();
    challengeStarts.clear();
    enrollmentStarts.clear();
  }

  return { authenticate, handle, validateSession, sessionIsLive, touchSession, holdMedia, close };
}
