import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StartupError } from './ops-log.mjs';

const KEY_BYTES = 32;
const PRIVATE_MODE = 0o600;
const lockOwnerPattern = /^owner\.([1-9][0-9]*)\.[\da-f-]{36}$/;
const bootIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const startTicksPattern = /^[0-9]{1,20}$/;
const abandonedTempPattern = /^\.(?:state\.json|audit(?:-anon|-denied)?-checkpoint\.json)\.[\da-f-]{36}\.tmp$/;
const persistedDataPattern = /^(?:state\.json|audit-denied-checkpoint\.json|audit(?:-anon)?(?:-checkpoint\.json|\.[0-9]{16}\.jsonl))$/;

function lstatIfPresent(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function canonicalPath(path) {
  if (lstatIfPresent(path)) return realpathSync(path);
  const parent = dirname(path);
  return join(canonicalPath(parent), basename(path));
}

function containsPath(directory, file) {
  const fromDirectory = relative(directory, file);
  return fromDirectory !== '..' && !fromDirectory.startsWith(`..${sep}`) && !isAbsolute(fromDirectory);
}

function keyLocation({ dataDir, keyFile }) {
  if (typeof keyFile !== 'string' || !isAbsolute(keyFile)) {
    throw new StartupError('key_location');
  }
  const directory = resolve(dataDir);
  const path = resolve(keyFile);
  if (containsPath(directory, path) || containsPath(canonicalPath(directory), canonicalPath(path))) {
    throw new StartupError('key_location');
  }
  return path;
}

export function syncDirectory(directory) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function isSystemdCredential(path, file) {
  const directory = process.env.CREDENTIALS_DIRECTORY;
  if (process.platform !== 'linux' || !directory || !/^\/run\/credentials\/[\w:.@\\-]+\.service$/.test(directory) ||
      path !== join(directory, 'master.key') || !file.isFile() || file.uid !== 0 || file.gid !== 0 ||
      (file.mode & 0o7777) !== 0o440) return false;
  // systemd 257 通过 ACL 授权服务账户读取这个由 root 所有的凭据挂载点。
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== 0 || info.gid !== 0 || (info.mode & 0o7777) !== 0o550) return false;
  return ['/run', '/run/credentials'].every(path => {
    const parent = lstatSync(path);
    return parent.isDirectory() && parent.uid === 0 && parent.gid === 0 && (parent.mode & 0o022) === 0;
  });
}

export function readPrivateFile(path, { optional = false, key = false } = {}) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    const mode = info.mode & 0o7777;
    const validMode = mode === PRIVATE_MODE || (key && (mode === 0o400 || (mode === 0o440 && isSystemdCredential(path, info))));
    if (!info.isFile() || !validMode) {
      throw new StartupError(key ? 'key_permissions' : 'data_file_mode');
    }
    if (key && info.size !== KEY_BYTES) throw new StartupError('key_size');
    const value = readFileSync(fd);
    if (key && value.length !== KEY_BYTES) {
      value.fill(0);
      throw new StartupError('key_read');
    }
    return value;
  } finally {
    closeSync(fd);
  }
}

export function readMasterKey(config) {
  try {
    const key = readPrivateFile(keyLocation(config), { optional: true, key: true });
    if (!key) throw new StartupError('key_missing');
    return key;
  } catch (error) {
    if (error instanceof StartupError) throw error;
    throw new StartupError('key_read', error);
  }
}

export function writePrivateFile(path, value, { exclusive = false } = {}) {
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  let created = false;
  let installed = false;
  try {
    const fd = openSync(temporary, 'wx', PRIVATE_MODE);
    created = true;
    try {
      writeFileSync(fd, value);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (exclusive) linkSync(temporary, path);
    else renameSync(temporary, path);
    installed = true;
    if (exclusive) unlinkSync(temporary);
    syncDirectory(directory);
  } catch (error) {
    if (installed) error.installed = true;
    throw error;
  } finally {
    if (created) rmSync(temporary, { force: true });
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

let bootId;

function currentBootId() {
  if (bootId !== undefined) return bootId;
  bootId = null;
  try {
    let value;
    if (process.platform === 'linux') value = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');
    if (process.platform === 'darwin') {
      value = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000, maxBuffer: 1024,
      });
    }
    const id = value?.trim().toLowerCase();
    if (id && bootIdPattern.test(id)) bootId = id;
  } catch {
    // 无法核实时保留 PID 检查，不能把缺失的身份当作锁已过期。
  }
  return bootId;
}

function linuxProcess(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const endOfName = stat.lastIndexOf(')');
    if (endOfName < 0) return null;
    const fields = stat.slice(endOfName + 2).trimEnd().split(' ');
    // /proc 的进程名可能含空格或括号。右括号后的第一列是状态，第 20 列是启动 tick。
    if (startTicksPattern.test(fields[19] ?? '')) return { state: fields[0], startTicks: fields[19] };
  } catch {
    // 进程可能已退出，或当前进程无权读取 /proc。
  }
  return null;
}

function legacyOwnerChanged(pid, uid) {
  if (process.platform !== 'linux') return false;
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const uids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status);
    return !!uids && uids.slice(1).every(value => Number(value) !== uid);
  } catch {
    return false;
  }
}

function lockOwnerIdentity(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || (file.mode & 0o7777) !== PRIVATE_MODE || file.size > 160) throw new StartupError('lock_invalid');
    if (file.size === 0) return { uid: file.uid, identity: null };
    let identity;
    try {
      identity = JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      throw new StartupError('lock_invalid');
    }
    if (!isObject(identity) || Object.keys(identity).length !== 2 ||
        (identity.bootId !== null && (typeof identity.bootId !== 'string' || !bootIdPattern.test(identity.bootId))) ||
        (identity.startTicks !== null && (typeof identity.startTicks !== 'string' || !startTicksPattern.test(identity.startTicks)))) {
      throw new StartupError('lock_invalid');
    }
    return { uid: file.uid, identity };
  } finally {
    closeSync(fd);
  }
}

function isLiveLockOwner(pid, { uid, identity }) {
  const boot = currentBootId();
  if (boot && identity?.bootId && identity.bootId !== boot) return false;
  if (!processAlive(pid)) return false;
  const candidate = linuxProcess(pid);
  if (candidate?.state === 'Z' || candidate?.state === 'X') return false;
  if (!identity) return !legacyOwnerChanged(pid, uid);
  return !identity.startTicks || !candidate || identity.startTicks === candidate.startTicks;
}

function recoverLock(directory) {
  const info = lstatIfPresent(directory);
  if (!info) return;
  if (!info.isDirectory()) throw new StartupError('lock_invalid');
  let owners;
  try {
    owners = readdirSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (owners.length === 0) return;
  const match = lockOwnerPattern.exec(owners[0]);
  const pid = Number(match?.[1]);
  if (owners.length !== 1 || !Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) throw new StartupError('lock_invalid');
  const ownerFile = join(directory, owners[0]);
  // 仅删除已退出进程专有的标记。之后的 rename 不会替换另一进程的非空目录。
  try {
    const owner = lockOwnerIdentity(ownerFile);
    if (isLiveLockOwner(pid, owner)) throw new StartupError(owner.identity ? 'lock_busy' : 'lock_legacy_busy');
    unlinkSync(ownerFile);
  } catch (error) {
    if (error instanceof StartupError) throw error;
    if (error.code !== 'ENOENT') throw new StartupError('lock_invalid', error);
  }
}

function acquireStoreLock(dataDir) {
  const directory = resolve(dataDir);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700) {
    throw new StartupError('data_dir_mode');
  }
  const lock = join(directory, '.writer.lock');
  const staging = mkdtempSync(join(directory, '.writer-'));
  const owner = `owner.${process.pid}.${randomUUID()}`;
  let acquired = false;
  try {
    const bootId = currentBootId();
    const startTicks = linuxProcess(process.pid)?.startTicks ?? null;
    const marker = bootId || startTicks ? JSON.stringify({ bootId, startTicks }) : '';
    writePrivateFile(join(staging, owner), marker, { exclusive: true });
    for (let attempt = 0; attempt < 32; attempt++) {
      try {
        renameSync(staging, lock);
        acquired = true;
        break;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        recoverLock(lock);
      }
    }
    if (!acquired) throw new StartupError('lock_unavailable');
  } finally {
    if (!acquired) rmSync(staging, { recursive: true, force: true });
  }
  return () => {
    rmSync(join(lock, owner), { force: true });
    try {
      rmdirSync(lock);
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
    }
  };
}

export function withStoreLock(dataDir, run) {
  const release = acquireStoreLock(dataDir);
  let result;
  try {
    result = run();
    if (result && typeof result.then === 'function') return Promise.resolve(result).finally(release);
  } catch (error) {
    release();
    throw error;
  }
  release();
  return result;
}

export function initKey(config) {
  const keyFile = keyLocation(config);
  return withStoreLock(config.dataDir, () => {
    if (lstatIfPresent(keyFile)) {
      readMasterKey(config).fill(0);
      return false;
    }
    if (readdirSync(config.dataDir).some((name) => persistedDataPattern.test(name) || abandonedTempPattern.test(name))) {
      throw new Error('数据目录已有数据，须还原原来的主密钥');
    }
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
    const key = randomBytes(KEY_BYTES);
    try {
      writePrivateFile(keyFile, key, { exclusive: true });
    } finally {
      key.fill(0);
    }
    return true;
  });
}

function newState() {
  return { users: [], devices: [], settings: {}, sessions: [], challenges: [], limits: {} };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateState(state) {
  if (!isObject(state) || !['users', 'devices', 'sessions', 'challenges'].every((key) => Array.isArray(state[key])) ||
      !isObject(state.settings) || !isObject(state.limits)) {
    throw new StartupError('data_invalid');
  }
  return state;
}

function freezeJson(value) {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) freezeJson(item);
    Object.freeze(value);
  }
  return value;
}

function parseState(bytes) {
  let document;
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new StartupError('data_json');
  }
  return validateState(document);
}

function stateKeyId(key) {
  return createHash('sha256').update('amt-console/state/v1\0').update(key).digest('hex');
}

export function parseStateSnapshot(bytes, key) {
  const { keyId, ...state } = parseState(bytes);
  if (keyId !== undefined && keyId !== stateKeyId(key)) throw new StartupError('key_mismatch');
  return { state, keyId };
}

export function readStateSnapshot(dataDir, key) {
  const bytes = readPrivateFile(join(dataDir, 'state.json'), { optional: true });
  return bytes ? parseStateSnapshot(bytes, key) : null;
}

export function webhookDestinationId(key, target) {
  return createHmac('sha256', key).update('amt-console/webhook-destination/v1\0').update(target).digest('base64url');
}

function associatedData(value) {
  if ((typeof value !== 'string' && !Buffer.isBuffer(value)) || !value.length) {
    throw new TypeError('加密记录须提供非空关联数据');
  }
  return Buffer.from(value);
}

function envelopePart(encoded, bytes) {
  const value = Buffer.from(encoded, 'base64url');
  if (value.toString('base64url') !== encoded || (bytes !== undefined && value.length !== bytes)) {
    throw new Error('加密记录格式无效');
  }
  return value;
}

export function openStore(config) {
  let release;
  let masterKey;
  try {
    release = acquireStoreLock(config.dataDir);
    masterKey = readMasterKey(config);
    const keyId = stateKeyId(masterKey);
    const path = join(config.dataDir, 'state.json');
    const stored = readStateSnapshot(config.dataDir, masterKey);
    const fileNames = readdirSync(config.dataDir);
    if (!stored && fileNames.some((name) => name !== 'state.json' && persistedDataPattern.test(name))) {
      throw new StartupError('data_missing');
    }
    let state = freezeJson(stored?.state ?? newState());
    let serialized = JSON.stringify(state);
    if (stored?.keyId === undefined) writePrivateFile(path, `${JSON.stringify({ ...state, keyId })}\n`);
    for (const name of fileNames) {
      if (abandonedTempPattern.test(name)) rmSync(join(config.dataDir, name), { force: true });
    }
    let closed = false;
    let updating = false;
    let writeGuard;

    function assertOpen() {
      if (closed) throw new Error('数据存储已关闭');
    }

    return {
      get state() {
        assertOpen();
        return state;
      },
      setWriteGuard(guard) {
        assertOpen();
        if (typeof guard !== 'function') throw new TypeError('写入检查必须是函数');
        if (writeGuard) throw new Error('已安装数据写入检查');
        writeGuard = guard;
        return () => { if (writeGuard === guard) writeGuard = undefined; };
      },
      update(run) {
        assertOpen();
        if (updating) throw new Error('不能嵌套更新数据');
        writeGuard?.();
        updating = true;
        try {
          const draft = structuredClone(state);
          const result = run(draft);
          if (result && typeof result.then === 'function') {
            Promise.resolve(result).catch(() => {});
            throw new TypeError('数据更新回调必须同步执行');
          }
          delete draft.keyId;
          const next = JSON.stringify(draft);
          if (next !== serialized) {
            const nextState = freezeJson(parseState(Buffer.from(next ?? '')));
            writeGuard?.();
            try {
              writePrivateFile(path, `${JSON.stringify({ ...nextState, keyId })}\n`);
            } catch (error) {
              if (error.installed) {
                state = nextState;
                serialized = next;
              }
              throw error;
            }
            state = nextState;
            serialized = next;
          }
          return result;
        } finally {
          updating = false;
        }
      },
      webhookDestinationId(target) {
        assertOpen();
        return webhookDestinationId(masterKey, target);
      },
      seal(plaintext, aad) {
        assertOpen();
        if (typeof plaintext !== 'string' && !Buffer.isBuffer(plaintext)) {
          throw new TypeError('加密内容必须是字符串或字节缓冲区');
        }
        const nonce = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', masterKey, nonce);
        cipher.setAAD(associatedData(aad));
        const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        return ['v1', ...[nonce, ciphertext, cipher.getAuthTag()].map((part) => part.toString('base64url'))].join('.');
      },
      unseal(envelope, aad) {
        assertOpen();
        const context = associatedData(aad);
        try {
          const parts = envelope.split('.');
          if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('加密记录版本无效');
          const decipher = createDecipheriv('aes-256-gcm', masterKey, envelopePart(parts[1], 12));
          decipher.setAAD(context);
          decipher.setAuthTag(envelopePart(parts[3], 16));
          return Buffer.concat([decipher.update(envelopePart(parts[2])), decipher.final()]);
        } catch {
          throw new Error('无法验证或打开加密记录');
        }
      },
      close() {
        if (closed) return;
        if (updating) throw new Error('数据更新中不能关闭存储');
        closed = true;
        writeGuard = undefined;
        masterKey.fill(0);
        release();
      },
    };
  } catch (error) {
    masterKey?.fill(0);
    release?.();
    if (error instanceof StartupError) throw error;
    throw new StartupError('data_open', error);
  }
}
