import { auditStateChange } from './audit-operation.mjs';
import { ApiError } from './errors.mjs';
import {
  assertStrongPassword, clearAccountLoginLimits, invalidateUser, newUser,
  normalizeUsername, usernameTaken, validateUserInput,
} from './identity.mjs';
import { hashPassword } from './identity-crypto.mjs';
import { normalizeAddress } from './targets.mjs';

function findAccount(state, username) {
  const user = state.users.find(entry => entry.username === username);
  if (!user) throw new ApiError(404, 'not_found', '没有找到该账号。');
  return user;
}

function auditLocalChange(audit, type, action, username, summary, apply, context) {
  const record = (type, summary, ok, details) => audit.record({ type, user: null, ip: '本机', ok, summary, details });
  return auditStateChange(record, {
    type, summary: `root ${summary}`, details: { actor: 'root', username, action, via: 'local', ...context },
  }, apply);
}

async function passwordHashFor(username, readPassword) {
  const password = await readPassword();
  assertStrongPassword(password, username);
  return hashPassword(password);
}

export async function createLocalAdmin({ store, audit }, { username, displayName = username }, readPassword) {
  const input = validateUserInput({ username, displayName, role: 'admin' }, true);
  const assertAvailable = state => {
    if (usernameTaken(state, input.username)) throw new ApiError(409, 'duplicate', '这个用户名已经使用过。');
  };
  assertAvailable(store.state);
  const passwordHash = await passwordHashFor(input.username, readPassword);
  assertAvailable(store.state);
  auditLocalChange(audit, 'user.create', 'create-admin', input.username, '通过本地恢复命令创建管理员', () => store.update(state => {
    state.users.push(newUser(input, passwordHash, Date.now(), false));
  }), { role: 'admin' });
}

export async function recoverLocalUser({ store, audit }, operation, rawUsername, rawSource, readPassword) {
  const username = normalizeUsername(rawUsername);
  if (!username) throw new ApiError(422, 'validation', '请输入 3 到 32 位小写字母或数字的用户名。');
  const source = normalizeAddress(rawSource);
  if (rawSource !== undefined && !source) throw new ApiError(422, 'validation', '来源必须为一个 IP 地址。');
  findAccount(store.state, username);

  if (operation === 'unlock') {
    auditLocalChange(audit, 'user.update', operation, username, '通过本地恢复命令解除账号锁定',
      () => store.update(state => clearAccountLoginLimits(state, username, source ?? undefined)), source ? { source } : {});
  } else if (operation === 'reset-password') {
    const passwordHash = await passwordHashFor(username, readPassword);
    auditLocalChange(audit, 'user.update', operation, username, '通过本地恢复命令重置密码', () => store.update(state => {
      const user = findAccount(state, username);
      user.passwordHash = passwordHash;
      user.mustChangePassword = false;
      user.tempPasswordExpiresAt = null;
      invalidateUser(state, user.id);
    }));
  } else if (operation === 'reset-totp') {
    auditLocalChange(audit, 'user.update', operation, username, '通过本地恢复命令重置两步验证', () => store.update(state => {
      const user = findAccount(state, username);
      user.totp = null;
      invalidateUser(state, user.id);
    }));
  } else {
    throw new Error('本地恢复操作无效');
  }
}
