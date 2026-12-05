import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const KEY_BYTES = 32;
const PRIVATE_MODE = 0o600;
const lockOwnerPattern = /^owner\.([1-9][0-9]*)\.[\da-f-]{36}$/;
const abandonedTempPattern = /^\.(?:state\.json|audit-checkpoint\.json)\.[\da-f-]{36}\.tmp$/;
const persistedDataPattern = /^(?:state\.json|audit-checkpoint\.json|audit\.[0-9]{16}\.jsonl)$/;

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
    throw new Error('主密钥必须配置为绝对路径');
  }
  const directory = resolve(dataDir);
  const path = resolve(keyFile);
  if (containsPath(directory, path) || containsPath(canonicalPath(directory), canonicalPath(path))) {
    throw new Error('主密钥文件必须放在数据目录之外');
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

function isSystemdCredential(path, file) {
  const directory = process.env.CREDENTIALS_DIRECTORY;
  if (process.platform !== 'linux' || !directory || !/^\/run\/credentials\/[^/]+\.service$/.test(directory) ||
      path !== join(directory, 'master.key') || file.uid !== 0 || file.gid !== 0) return false;
  // systemd 257 通过 ACL 授权服务账户读取这个由 root 所有的凭据挂载点。
  const info = lstatSync(directory);
  return info.isDirectory() && info.uid === 0 && info.gid === 0 &&
    (info.mode & 0o7777) === 0o550 && realpathSync(directory) === directory;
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
      throw new Error(key ? '主密钥权限须为 0600、0400 或受保护的 systemd 凭据' : '数据文件必须是权限为 0600 的普通文件');
    }
    if (key && info.size !== KEY_BYTES) throw new Error('主密钥文件必须含有 32 个原始字节');
    const value = readFileSync(fd);
    if (key && value.length !== KEY_BYTES) {
      value.fill(0);
      throw new Error('读取时主密钥文件发生改变');
    }
    return value;
  } finally {
    closeSync(fd);
  }
}

export function readMasterKey(config) {
  const key = readPrivateFile(keyLocation(config), { optional: true, key: true });
  if (!key) {
    throw new Error('主密钥文件缺失。新安装须先初始化，已有数据须还原原来的主密钥。');
  }
  return key;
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

function recoverLock(directory) {
  const info = lstatIfPresent(directory);
  if (!info) return;
  if (!info.isDirectory()) throw new Error('数据目录的写锁不合法');
  let owners;
  try {
    owners = readdirSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (owners.length === 0) return;
  const match = lockOwnerPattern.exec(owners[0]);
  if (owners.length !== 1 || !match) throw new Error('数据目录的写锁不合法');
  if (processAlive(Number(match[1]))) throw new Error('数据目录已有进程在写入，请先停止该进程');
  // 仅删除已退出进程专有的标记。之后的 rename 不会替换另一进程的非空目录。
  try {
    unlinkSync(join(directory, owners[0]));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function acquireStoreLock(dataDir) {
  const directory = resolve(dataDir);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700) {
    throw new Error('数据目录必须是权限为 0700 的普通目录');
  }
  const lock = join(directory, '.writer.lock');
  const staging = mkdtempSync(join(directory, '.writer-'));
  const owner = `owner.${process.pid}.${randomUUID()}`;
  let acquired = false;
  try {
    writeFileSync(join(staging, owner), '', { flag: 'wx', mode: PRIVATE_MODE });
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
    if (!acquired) throw new Error('无法取得数据目录写锁');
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
    throw new Error('数据文件格式无效');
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
    throw new Error('无法读取数据文件，JSON 格式无效');
  }
  return validateState(document);
}

function stateKeyId(key) {
  return createHash('sha256').update('amt-console/state/v1\0').update(key).digest('hex');
}

export function readStateSnapshot(dataDir, key) {
  const bytes = readPrivateFile(join(dataDir, 'state.json'), { optional: true });
  if (!bytes) return null;
  const { keyId, ...state } = parseState(bytes);
  if (keyId !== undefined && keyId !== stateKeyId(key)) throw new Error('数据目录使用了另一把主密钥');
  return { state, keyId };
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
  const release = acquireStoreLock(config.dataDir);
  let masterKey;
  try {
    masterKey = readMasterKey(config);
    const keyId = stateKeyId(masterKey);
    const path = join(config.dataDir, 'state.json');
    const stored = readStateSnapshot(config.dataDir, masterKey);
    const fileNames = readdirSync(config.dataDir);
    if (!stored && fileNames.some((name) => name !== 'state.json' && persistedDataPattern.test(name))) {
      throw new Error('状态文件缺失，须还原与审计记录配套的数据');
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
    release();
    throw error;
  }
}
