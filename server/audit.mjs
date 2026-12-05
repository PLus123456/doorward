import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, openSync, readdirSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { ApiError } from './errors.mjs';
import { readMasterKey, readPrivateFile, readStateSnapshot, syncDirectory, writePrivateFile } from './store.mjs';

const FILE_NAME = /^audit\.([0-9]{16})\.jsonl$/;
const CHECKPOINT = 'audit-checkpoint.json';
const ZERO = { sequence: 0, hash: '0'.repeat(64) };
const DAY = 24 * 60 * 60 * 1000;
const OPEN_STORES = new WeakSet();
const TYPES = new Set([
  'login.ok', 'login.fail', 'login.locked', 'logout', 'session.start', 'session.end', 'power',
  'device.create', 'device.update', 'device.delete', 'user.create', 'user.update', 'user.delete',
  'account.password', 'account.totp', 'settings.update', 'denied',
]);
const COLUMNS = ['id', 'time', 'user', 'ip', 'type', 'deviceId', 'deviceName', 'summary', 'ok', 'details'];
const PRIVATE_FIELD = /password|passwd|passphrase|secret|credential|cookie|authorization|csrf|token|recoverycode|verificationcode|sessionid|masterkey|apikey|totpcode|otpcode|(^totp$)|(^otp$)/;

function signature(key, purpose, body) {
  return createHmac('sha256', key).update(`${purpose}\0`).update(JSON.stringify(body)).digest('hex');
}

function hashString(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function matchesSignature(actual, expected) {
  return hashString(actual) && timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}

function anchor(value) {
  return value && Number.isSafeInteger(value.sequence) && value.sequence >= 0 && hashString(value.hash);
}

function sameAnchor(left, right) {
  return left.sequence === right.sequence && left.hash === right.hash;
}

function withAuditKey(config, run) {
  const masterKey = readMasterKey(config);
  const key = createHmac('sha256', masterKey).update('amt-console/audit/v1').digest();
  try {
    return run(key, masterKey);
  } catch (error) {
    key.fill(0);
    throw error;
  } finally {
    masterKey.fill(0);
  }
}

function readCheckpoint(directory, files, initialized, key) {
  const bytes = readPrivateFile(join(directory, CHECKPOINT), { optional: true });
  if (!bytes) {
    if (initialized || files.length) throw new Error('审计检查点缺失');
    return null;
  }
  try {
    const { mac, version, base, head } = JSON.parse(bytes.toString('utf8'));
    const body = { version, base, head };
    if (version === 1 && anchor(base) && anchor(head) && base.sequence <= head.sequence &&
        matchesSignature(mac, signature(key, 'checkpoint', body)) &&
        bytes.equals(Buffer.from(`${JSON.stringify({ ...body, mac })}\n`))) {
      return { base, head };
    }
  } catch {
    // 日志校验错误不包含磁盘内容。
  }
  throw new Error('审计检查点校验失败');
}

function writeCheckpoint(directory, { base, head }, key) {
  const body = { version: 1, base, head };
  const mac = signature(key, 'checkpoint', body);
  writePrivateFile(join(directory, CHECKPOINT), `${JSON.stringify({ ...body, mac })}\n`);
}

function readRow(bytes, previous, key, file, line) {
  try {
    const { hash, ...body } = JSON.parse(bytes.toString('utf8'));
    const { sequence, prevHash, time } = body;
    if (sequence === previous.sequence + 1 && prevHash === previous.hash && Number.isFinite(Date.parse(time)) &&
        matchesSignature(hash, signature(key, 'record', body)) && bytes.equals(Buffer.from(JSON.stringify({ ...body, hash })))) {
      return { ...body, hash };
    }
  } catch {
    // 单行损坏时只报告文件名和位置。
  }
  throw new Error(`审计记录校验失败（${file} 第 ${line} 行）`);
}

function parseSegment(data, file, start, key, onRecord) {
  let bytes = 0;
  let line = 0;
  let end = start;
  let latestTime = -Infinity;
  let day;
  for (let newline = data.indexOf(10, bytes); newline >= 0; newline = data.indexOf(10, bytes)) {
    const row = readRow(data.subarray(bytes, newline), end, key, file, ++line);
    end = { sequence: row.sequence, hash: row.hash };
    latestTime = Math.max(latestTime, Date.parse(row.time));
    day ??= row.time.slice(0, 10);
    bytes = newline + 1;
    onRecord?.(row);
  }
  return { file, start, end, bytes, fileBytes: data.length, latestTime, day };
}

function inspect(directory, initialized, key) {
  const files = readdirSync(directory).filter((name) => FILE_NAME.test(name)).sort();
  const checkpoint = readCheckpoint(directory, files, initialized, key);
  const { base, head } = checkpoint ?? { base: ZERO, head: ZERO };
  const segments = [];
  const stale = [];
  let observed = base;
  let observedHead = sameAnchor(base, head);
  let unfinished;
  for (const file of files) {
    const sequence = Number(FILE_NAME.exec(file)[1]);
    if (sequence <= base.sequence) {
      stale.push(file);
      continue;
    }
    if (sequence !== observed.sequence + 1) throw new Error(`审计分段缺失或顺序无效（${file}）`);
    const data = readPrivateFile(join(directory, file));
    const segment = parseSegment(data, file, observed, key, (row) => {
      if (sameAnchor(row, head)) observedHead = true;
    });
    if (segment.bytes === 0 || segment.bytes !== segment.fileBytes) {
      if (!observedHead || file !== files.at(-1)) throw new Error(`审计分段被截断（${file}）`);
      unfinished = segment;
    }
    if (segment.bytes) segments.push(segment);
    observed = segment.end;
  }
  if (!observedHead) throw new Error('审计记录与最近检查点不一致');
  return { checkpoint, base, observed, segments, stale, unfinished };
}

export function verifyAudit(config) {
  return withAuditKey(config, (key, masterKey) => {
    try {
      const state = readStateSnapshot(config.dataDir, masterKey)?.state;
      const result = inspect(config.dataDir, state?.auditInitialized === true, key);
      if (result.unfinished) throw new Error(`发现未完成的审计写入（${result.unfinished.file}）`);
      return { records: result.observed.sequence - result.base.sequence, lastSequence: result.observed.sequence };
    } finally {
      key.fill(0);
    }
  });
}

function append(directory, file, bytes, size) {
  const path = join(directory, file);
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, flags | (size === 0 ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o7777) !== 0o600 || info.size !== size) {
      throw new Error('审计文件在追加前发生变化');
    }
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (size === 0) syncDirectory(directory);
}

function recoverTail(directory, { file, bytes, fileBytes }) {
  const path = join(directory, file);
  if (bytes === 0) {
    rmSync(path);
    syncDirectory(directory);
    return;
  }
  const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o7777) !== 0o600 || info.size !== fileBytes) {
      throw new Error('恢复时审计文件发生变化');
    }
    ftruncateSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readSnapshotBytes(directory, { file, bytes }) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(join(directory, file), flags);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o7777) !== 0o600 || info.size < bytes) {
      throw new Error('审计分段发生变化');
    }
    // 活动分段在导出期间可能继续追加，只读取快照内已提交的前缀。
    const data = Buffer.allocUnsafe(bytes);
    for (let offset = 0; offset < bytes;) {
      const bytesRead = readSync(fd, data, offset, bytes - offset, offset);
      if (!bytesRead) throw new Error('审计分段被截断');
      offset += bytesRead;
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

function text(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function sanitizeDetails(details) {
  let remaining = 128;
  function sanitize(value, depth) {
    if (--remaining < 0 || depth >= 6) return null;
    if (typeof value === 'string') return text(value, 512);
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (Array.isArray(value)) return value.slice(0, 24).map((item) => sanitize(item, depth + 1));
    if (!value || typeof value !== 'object') return null;
    const entries = Object.entries(value).slice(0, 24).filter(([key]) => {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      return key.length <= 80 && !['__proto__', 'constructor', 'prototype'].includes(key) && !PRIVATE_FIELD.test(normalized);
    });
    return Object.fromEntries(entries.map(([key, item]) => [key, sanitize(item, depth + 1)]));
  }
  return details && typeof details === 'object' && !Array.isArray(details) ? sanitize(details, 0) : {};
}

function invalidQuery(field) {
  return new ApiError(422, 'validation', '操作记录的筛选条件无效。', { fields: { [field]: '请填写有效的筛选条件。' } });
}

function unavailable() {
  return new ApiError(503, 'internal', '操作记录暂时无法写入。');
}

function positiveParam(params, key, fallback) {
  const value = params.get(key);
  if (!value) return fallback;
  const number = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(number) || number < 1) throw invalidQuery(key);
  return number;
}

function filterParams(params, restrictedUser, cutoff) {
  const since = params.get('since');
  const types = (params.get('type') ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  const user = params.get('user');
  const deviceId = params.get('deviceId');
  if (types.some((type) => !TYPES.has(type))) throw invalidQuery('type');
  const sinceMs = since ? Date.parse(since) : -Infinity;
  if (Number.isNaN(sinceMs)) throw invalidQuery('since');
  return (row) => (restrictedUser === null || row.user === restrictedUser) && (!user || row.user === user) &&
    (!deviceId || row.deviceId === deviceId) && (!types.length || types.includes(row.type)) &&
    Date.parse(row.time) >= Math.max(sinceMs, cutoff);
}

function publicRecord({ sequence, prevHash, hash, ...body }) {
  return body;
}

function csvValue(value) {
  let cell = value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/^(?:[\t\r\n]|\s*[-=+@－＝＋＠])/u.test(cell)) cell = `'${cell}`;
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

function matchingSegment(data, segment, key, accept) {
  const rows = [];
  const read = parseSegment(data, segment.file, segment.start, key, (row) => {
    if (accept(row)) rows.push(publicRecord(row));
  });
  if (read.bytes !== segment.bytes || read.fileBytes !== segment.bytes || !sameAnchor(segment.end, read.end)) {
    throw new Error('审计分段发生变化');
  }
  return rows.reverse();
}

export function openAudit(config, store) {
  if (OPEN_STORES.has(store)) throw new Error('审计存储已经打开');
  const directory = config.dataDir;
  const maxBytes = config.auditMaxBytes ?? 32 * 1024 * 1024;
  const retentionDays = config.auditRetentionDays ?? 365;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 512 || !Number.isFinite(retentionDays) || retentionDays <= 0) {
    throw new Error('审计大小或保留期限配置无效');
  }
  const segmentLimit = Math.min(4 * 1024 * 1024, Math.floor(maxBytes / 4));
  const retention = retentionDays * DAY;

  return withAuditKey(config, (key) => {
    const initialized = store.state.auditInitialized === true;
    const { checkpoint, base, observed, segments, stale, unfinished } = inspect(directory, initialized, key);
    let anchors = { base, head: observed };
    let bytes = segments.reduce((total, segment) => total + segment.bytes, 0);
    let failed = false;
    let closed = false;
    let exporting;

    function setAnchors(next) {
      writeCheckpoint(directory, next, key);
      anchors = next;
    }

    function discard(files) {
      if (!files.length) return;
      for (const file of files) rmSync(join(directory, file), { force: true });
      syncDirectory(directory);
    }

    function prune(now, incoming = 0) {
      let count = 0;
      let remaining = bytes;
      for (const segment of segments) {
        if (segment.latestTime >= now - retention && remaining + incoming <= maxBytes) break;
        remaining -= segment.bytes;
        count++;
      }
      if (!count) return;
      // 先提交新的起点，断电后可安全清除仍留在磁盘上的过期分段。
      setAnchors({ base: segments[count - 1].end, head: anchors.head });
      const removable = [];
      for (const { file, bytes: fileBytes } of segments.splice(0, count)) {
        const pending = exporting?.pending.get(file);
        if (!pending) {
          removable.push(file);
          continue;
        }
        // 快照只读原长度，磁盘限额需要计入此段轮转时的完整长度。
        pending.retiredBytes = fileBytes;
        exporting.retiredBytes += fileBytes;
      }
      discard(removable);
      bytes = remaining;
    }

    function assertWritable() {
      if (closed || failed) throw unavailable();
      try {
        void store.state;
      } catch {
        throw unavailable();
      }
    }

    // 通过认证但尚未来得及写检查点的尾部记录仍可恢复。只有其后的半行会被截短。
    if (unfinished) recoverTail(directory, unfinished);
    if (!checkpoint || !sameAnchor(observed, checkpoint.head)) setAnchors(anchors);
    if (!initialized) store.update((draft) => { draft.auditInitialized = true; });
    discard(stale);
    prune(Date.now());
    const removeWriteGuard = store.setWriteGuard(assertWritable);
    const timer = setInterval(() => {
      if (closed || failed) return;
      try {
        assertWritable();
        prune(Date.now());
      } catch {
        failed = true;
      }
    }, DAY / 24);
    timer.unref();
    OPEN_STORES.add(store);

    function* matchingRecords(accept) {
      for (let index = segments.length - 1; index >= 0; index--) {
        const segment = segments[index];
        try {
          const data = readPrivateFile(join(directory, segment.file));
          yield* matchingSegment(data, segment, key, accept);
        } catch {
          failed = true;
          throw unavailable();
        }
      }
    }

    function releaseExport(snapshot) {
      if (exporting !== snapshot) return;
      exporting = undefined;
      try {
        const retired = [...snapshot.pending.values()].filter(({ retiredBytes }) => retiredBytes > 0);
        discard(retired.map(({ file }) => file));
      } catch {
        failed = true;
      } finally {
        snapshot.pending.clear();
      }
    }

    function stopExport() {
      const snapshot = exporting;
      if (!snapshot) return;
      snapshot.stream.destroy();
      releaseExport(snapshot);
    }

    function startExport(params) {
      assertWritable();
      const cutoff = Date.now() - retention;
      const accept = filterParams(params, null, cutoff);
      if (exporting) {
        throw new ApiError(429, 'rate_limited', '已有操作记录正在导出，请稍后重试。', { retryAfterSec: 1 });
      }
      const captured = segments.filter((segment) => segment.latestTime >= cutoff)
        .map(({ file, start, end, bytes }) => ({ file, start, end, bytes, retiredBytes: 0 })).reverse();
      const snapshot = { pending: new Map(captured.map((segment) => [segment.file, segment])), retiredBytes: 0 };

      async function* lines() {
        yield `${COLUMNS.join(',')}\r\n`;
        for (const segment of captured) {
          // 每次只读一段，先关闭文件，再向客户端写出或等待背压。
          await setImmediate();
          if (snapshot.stream.destroyed) return;
          assertWritable();
          let rows;
          try {
            const data = readSnapshotBytes(directory, segment);
            rows = matchingSegment(data, segment, key, accept);
            if (segment.retiredBytes) {
              discard([segment.file]);
              snapshot.retiredBytes -= segment.retiredBytes;
            }
            snapshot.pending.delete(segment.file);
          } catch {
            failed = true;
            throw unavailable();
          }
          for (const row of rows) yield `${COLUMNS.map((column) => csvValue(row[column])).join(',')}\r\n`;
        }
      }

      snapshot.stream = Readable.from(lines(), { objectMode: false, highWaterMark: 16 * 1024 });
      snapshot.stream.once('close', () => releaseExport(snapshot));
      exporting = snapshot;
      return snapshot.stream;
    }

    return {
      assertWritable,
      record({ type, user, ip, deviceId, deviceName, summary, ok = true, details }) {
        assertWritable();
        if (!TYPES.has(type)) throw new TypeError('未知的审计事件类型');
        const now = Date.now();
        const time = new Date(now).toISOString();
        const sequence = anchors.head.sequence + 1;
        if (!Number.isSafeInteger(sequence)) throw new Error('审计记录序号超出范围');
        const body = {
          id: randomUUID(), time, user: text(user, 128) || null, ip: text(ip, 128), type,
          deviceId: text(deviceId, 128) || null, deviceName: text(deviceName, 256) || null,
          summary: text(summary, 512), ok: ok === true, details: sanitizeDetails(details),
          sequence, prevHash: anchors.head.hash,
        };
        const pack = () => {
          const hash = signature(key, 'record', body);
          return { hash, value: Buffer.from(`${JSON.stringify({ ...body, hash })}\n`) };
        };
        let { hash, value } = pack();
        if (value.length > Math.min(maxBytes, 16 * 1024)) {
          body.details = { truncated: true };
          ({ hash, value } = pack());
        }
        if (value.length > maxBytes) throw new Error('审计记录超过已配置的大小上限');

        try {
          prune(now, value.length);
          if (exporting && bytes + exporting.retiredBytes + value.length > maxBytes) {
            stopExport();
            assertWritable();
          }
          const last = segments.at(-1);
          let segment = last;
          if (!last || last.day !== time.slice(0, 10) || last.bytes + value.length > segmentLimit) {
            const file = `audit.${String(sequence).padStart(16, '0')}.jsonl`;
            segment = { file, start: anchors.head, bytes: 0, latestTime: now, day: time.slice(0, 10) };
            segments.push(segment);
          }
          append(directory, segment.file, value, segment.bytes);
          const head = { sequence, hash };
          setAnchors({ base: anchors.base, head });
          segment.end = head;
          segment.bytes += value.length;
          segment.latestTime = Math.max(now, segment.latestTime);
          bytes += value.length;
        } catch {
          // I/O 故障后重启会依据检查点恢复，当前实例不再追加或导出。
          failed = true;
          throw unavailable();
        }
        return publicRecord(body);
      },
      query(params, restrictedUser) {
        assertWritable();
        if (restrictedUser !== null && typeof restrictedUser !== 'string') throw new TypeError('查询审计记录须指定账户权限');
        const page = positiveParam(params, 'page', 1);
        const pageSize = Math.min(100, positiveParam(params, 'pageSize', 15));
        const accept = filterParams(params, restrictedUser, Date.now() - retention);
        const offset = (page - 1) * pageSize;
        const items = [];
        let total = 0;
        for (const row of matchingRecords(accept)) {
          if (total >= offset && items.length < pageSize) items.push(row);
          total++;
        }
        return { items, page, pageSize, total };
      },
      csv: startExport,
      close() {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        stopExport();
        removeWriteGuard();
        key.fill(0);
        OPEN_STORES.delete(store);
      },
    };
  });
}
