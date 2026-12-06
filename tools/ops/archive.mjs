import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import {
  constants, createReadStream, createWriteStream, lstatSync, readdirSync, writeFileSync
} from 'node:fs';
import { link, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import {
  parseStateSnapshot, readMasterKey, readStateSnapshot, syncDirectory, webhookDestinationId, withStoreLock,
} from '../../server/store.mjs';
import { verifyAudit } from '../../server/audit.mjs';
import { bindLegacyWebhookSettings } from '../../server/identity-settings.mjs';

const MAGIC = Buffer.from('amt-console backup v1\n');
const NONCE_SIZE = 12;
const TAG_SIZE = 16;
const HEADER_SIZE = MAGIC.length + NONCE_SIZE;
const MAX_MANIFEST = 16 * 1024 * 1024;
// 与 Node 一次性读取状态文件的上限相同，分段审计文件仍按流处理。
const MAX_STATE_BYTES = 2 ** 31 - 1;
const INPUT_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const BACKUP_INFO = Buffer.from('amt-console/backup/v1');

class ArchiveError extends Error {}

function checkedName(name) {
  return name === 'state.json' || name === 'audit-denied-checkpoint.json' ||
    /^audit(?:-anon)?(?:-checkpoint\.json|\.[0-9]{16}\.jsonl)$/.test(name);
}

async function inputFile(path) {
  const file = await open(path, INPUT_FLAGS);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new ArchiveError('只能读取普通文件。');
    return { file, info };
  } catch (error) {
    await file.close();
    throw error;
  }
}

function backupKey(master) {
  return hkdfSync('sha256', master, Buffer.alloc(0), BACKUP_INFO, 32);
}

function restoreDecipher(key, nonce, tag) {
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(tag);
  return decipher;
}

async function* verifyCiphertext(source, decipher) {
  for await (const chunk of source) {
    decipher.update(chunk).fill(0);
    yield chunk;
  }
  decipher.final().fill(0);
}

function getMasterKey(dataDir, keyFile) {
  try {
    return readMasterKey({ dataDir, keyFile });
  } catch {
    throw new ArchiveError('请指定独立保存的主密钥文件，并检查路径、权限和文件格式。');
  }
}

function validateAudit(dataDir, keyFile) {
  try {
    verifyAudit({ dataDir, keyFile });
  } catch {
    throw new ArchiveError('数据的操作记录校验失败。');
  }
}

function archiveState({ state, keyId }, master) {
  const settings = bindLegacyWebhookSettings(state.settings, target => webhookDestinationId(master, target));
  // 恢复后的登录需要重新验证，旧会话和两步验证挑战不得重新生效。
  return Buffer.from(JSON.stringify({ ...state, keyId, settings, sessions: [], challenges: [] }));
}

function readState(dataDir, master) {
  try {
    return archiveState(readStateSnapshot(dataDir, master), master);
  } catch {
    throw new ArchiveError('无法读取状态文件，请检查数据目录与原主密钥。');
  }
}

async function* exportFiles(dataDir, manifest, header, state) {
  yield header;
  for (const entry of manifest) {
    if (entry.name === 'state.json') {
      yield state;
    } else {
      const { file, info } = await inputFile(join(dataDir, entry.name));
      try {
        if (info.size !== entry.size) throw new ArchiveError('制作备份时数据文件发生变化。');
        yield* file.createReadStream({ autoClose: false });
      } finally {
        await file.close();
      }
    }
  }
}

export async function backupData(dataDir, outputPath, keyFile) {
  dataDir = resolve(dataDir);
  outputPath = resolve(outputPath);
  keyFile = resolve(keyFile);
  if (!lstatSync(dataDir).isDirectory()) throw new ArchiveError('数据目录必须是普通目录。');

  return withStoreLock(dataDir, async () => {
    const master = getMasterKey(dataDir, keyFile);
    const nonce = randomBytes(NONCE_SIZE);
    let state, cipher;
    try {
      state = readState(dataDir, master);
      const key = backupKey(master);
      try {
        cipher = createCipheriv('aes-256-gcm', key, nonce);
      } finally {
        new Uint8Array(key).fill(0);
      }
    } finally {
      master.fill(0);
    }
    const manifest = readdirSync(dataDir).filter(checkedName).sort().map(name => {
      const info = lstatSync(join(dataDir, name));
      if (!info.isFile()) throw new ArchiveError('备份只接受普通数据文件。');
      return { name, size: name === 'state.json' ? state.length : info.size };
    });
    const header = Buffer.from(`${JSON.stringify(manifest)}\n`);
    if (header.length > MAX_MANIFEST + 1) throw new ArchiveError('备份文件清单超出上限。');
    validateAudit(dataDir, keyFile);

    const folder = await mkdtemp(join(dirname(outputPath), '.amt-backup-'));
    const staged = join(folder, 'archive');
    try {
      cipher.setAAD(MAGIC);
      writeFileSync(staged, Buffer.concat([MAGIC, nonce]), { flag: 'wx', mode: 0o600 });
      await pipeline(Readable.from(exportFiles(dataDir, manifest, header, state)), createGzip(), cipher,
        createWriteStream(staged, { flags: 'a' }));
      const file = await open(staged, 'a');
      try {
        await file.writeFile(cipher.getAuthTag());
        await file.sync();
      } finally {
        await file.close();
      }
      // 同目录原子发布，保留已有同名备份。
      await link(staged, outputPath);
      syncDirectory(dirname(outputPath));
    } finally {
      await rm(folder, { force: true, recursive: true });
    }
  });
}

function parseManifest(line) {
  let list;
  try {
    list = JSON.parse(line);
  } catch {
    throw new ArchiveError('备份文件清单无效。');
  }
  if (!Array.isArray(list)) throw new ArchiveError('备份文件清单无效。');
  const names = new Set();
  for (const entry of list) {
    if (typeof entry?.name !== 'string' || !checkedName(entry.name) || names.has(entry.name) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new ArchiveError('备份文件清单无效。');
    }
    names.add(entry.name);
  }
  if (!names.has('state.json')) throw new ArchiveError('备份中缺少状态文件。');
  return list;
}

async function migrateStateEntry(contents, size, master) {
  if (size > MAX_STATE_BYTES) throw new ArchiveError('备份中的状态文件超出大小上限。');
  const chunks = [];
  for await (const part of contents) chunks.push(part);
  const bytes = Buffer.concat(chunks, size);
  try {
    return archiveState(parseStateSnapshot(bytes, master), master);
  } catch {
    throw new ArchiveError('备份中的状态文件无效。');
  } finally {
    bytes.fill(0);
    for (const part of chunks) part.fill(0);
  }
}

async function importFiles(source, folder, master) {
  const reader = source[Symbol.asyncIterator]();
  const header = [];
  let headerSize = 0;
  let chunk;
  while (true) {
    const part = await reader.next();
    if (part.done) throw new ArchiveError('备份文件清单丢失。');
    const eol = part.value.indexOf(10);
    const prefix = eol < 0 ? part.value : part.value.subarray(0, eol);
    headerSize += prefix.length;
    if (headerSize > MAX_MANIFEST) throw new ArchiveError('备份文件清单超出上限。');
    header.push(prefix);
    if (eol >= 0) {
      chunk = part.value.subarray(eol + 1);
      break;
    }
  }

  async function* contents(size) {
    let remaining = size;
    while (remaining > 0) {
      if (!chunk.length) {
        const part = await reader.next();
        if (part.done) throw new ArchiveError('备份提前结束。');
        chunk = part.value;
      }
      const length = Math.min(remaining, chunk.length);
      const part = chunk.subarray(0, length);
      chunk = chunk.subarray(length);
      remaining -= length;
      yield part;
    }
  }

  for (const { name, size } of parseManifest(Buffer.concat(header, headerSize).toString('utf8'))) {
    const raw = contents(size);
    const output = name === 'state.json' ? [await migrateStateEntry(raw, size, master)] : raw;
    const file = await open(join(folder, name), 'wx', 0o600);
    try {
      for await (const part of output) await file.writeFile(part);
      await file.sync();
    } finally {
      await file.close();
    }
  }
  if (chunk.length || !(await reader.next()).done) throw new ArchiveError('备份中有额外数据。');
}

function assertNewDirectory(path) {
  if (lstatSync(path, { throwIfNoEntry: false })) throw new ArchiveError('恢复目标已存在，请指定新目录。');
}

export async function restoreData(inputPath, dataDir, keyFile) {
  dataDir = resolve(dataDir);
  keyFile = resolve(keyFile);
  assertNewDirectory(dataDir);
  const { file, info } = await inputFile(inputPath);
  let folder;
  let master;
  try {
    const header = Buffer.alloc(HEADER_SIZE);
    const tag = Buffer.alloc(TAG_SIZE);
    if (info.size <= HEADER_SIZE + TAG_SIZE ||
        (await file.read(header, 0, header.length, 0)).bytesRead !== header.length ||
        !header.subarray(0, MAGIC.length).equals(MAGIC) ||
        (await file.read(tag, 0, tag.length, info.size - tag.length)).bytesRead !== tag.length) {
      throw new ArchiveError('备份文件格式无效。');
    }
    master = getMasterKey(dataDir, keyFile);
    const key = backupKey(master);
    let verifier, decipher;
    try {
      const nonce = header.subarray(MAGIC.length);
      verifier = restoreDecipher(key, nonce, tag);
      decipher = restoreDecipher(key, nonce, tag);
    } finally {
      new Uint8Array(key).fill(0);
    }
    folder = await mkdtemp(join(dirname(dataDir), `.${basename(dataDir)}.restore-`));
    const payload = join(folder, '.payload.enc');
    try {
      const input = createReadStream(inputPath, {
        fd: file.fd, autoClose: false, start: header.length, end: info.size - tag.length - 1
      });
      // 先验证整个密文再解析。暂存认证过的原始密文，旧状态不会写入磁盘。
      await pipeline(input, source => verifyCiphertext(source, verifier), createWriteStream(payload, { flags: 'wx', mode: 0o600 }));
    } catch {
      throw new ArchiveError('无法验证或解密备份，请检查文件与原主密钥。');
    }
    await pipeline(createReadStream(payload), decipher, createGunzip(), source => importFiles(source, folder, master));
    await rm(payload);
    validateAudit(folder, keyFile);
    syncDirectory(folder);
    assertNewDirectory(dataDir);
    await rename(folder, dataDir);
    folder = undefined;
    syncDirectory(dirname(dataDir));
  } finally {
    master?.fill(0);
    await file.close();
    if (folder) await rm(folder, { force: true, recursive: true });
  }
}

export async function runArchiveCommand(operation, usage, task) {
  const args = process.argv.slice(2);
  if (args.length !== 3) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  try {
    await task(...args);
    console.log(`${operation}完成。`);
  } catch (error) {
    const message = error instanceof ArchiveError ? error.message : '请确认路径及权限、同名文件和服务是否已经停止。';
    console.error(`${operation}失败。${message}`);
    process.exitCode = 1;
  }
}
