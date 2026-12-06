import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, openSync, readdirSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { ApiError } from './errors.mjs';
import { logOperationalEvent } from './ops-log.mjs';
import { readMasterKey, readPrivateFile, readStateSnapshot, syncDirectory, writePrivateFile } from './store.mjs';

const MAIN = { stem: 'audit', file: /^audit\.([0-9]{16})\.jsonl$/, flag: 'auditInitialized' };
const ANONYMOUS = { stem: 'audit-anon', file: /^audit-anon\.([0-9]{16})\.jsonl$/, flag: 'auditAnonymousInitialized' };
const AUTHENTICATED = { stem: 'audit-denied', flag: 'auditDeniedInitialized' };
const ZERO = { sequence: 0, hash: '0'.repeat(64) };
const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60_000;
const ANONYMOUS_BYTES = 1024 * 1024;
const ANONYMOUS_GROUP_LIMIT = 96;
const BUCKET_DETAIL_LIMIT = 6;
const DENIAL_ACCOUNT_LIMIT = 128;
const DENIAL_GROUP_LIMIT = 4;
const DENIAL_HISTORY_BYTES = 8 * 1024;
const DENIAL_CHECKPOINT_BYTES = 4 * 1024 * 1024;
const INDEX_BYTES = 64;
const OPEN_STORES = new WeakSet();
const TYPES = [
  'login.ok', 'login.fail', 'login.locked', 'logout', 'session.start', 'session.end', 'power',
  'device.create', 'device.update', 'device.delete', 'user.create', 'user.update', 'user.delete',
  'account.password', 'account.totp', 'settings.update', 'denied', 'advanced.op',
];
const TYPE_CODES = new Map(TYPES.map((type, index) => [type, index + 1]));
const DENIAL_TYPES = new Set(['denied', 'login.fail', 'login.locked']);
const DENIAL_CODES = new Set([
  'unauthenticated', 'csrf', 'forbidden', 'host_not_allowed', 'setup_required', 'reauth_required',
  'not_found', 'not_available', 'validation', 'busy', 'rate_limited', 'locked', 'bad_credentials', 'bad_code',
  'device_unreachable', 'amt_auth_failed', 'amt_error', 'internal', 'stream_upgrade', 'destructive_operation', 'sensitive_reply',
]);
const ANONYMOUS_SUMMARY = { denied: '请求遭到拒绝。', 'login.fail': '认证失败。', 'login.locked': '锁定期间尝试认证。' };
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

function withAuditKeys(config, run) {
  const masterKey = readMasterKey(config);
  const keys = [MAIN, ANONYMOUS, AUTHENTICATED].map(({ stem }) =>
    createHmac('sha256', masterKey).update(`amt-console/${stem}/v1`).digest());
  try {
    return run(keys, masterKey);
  } catch (error) {
    for (const key of keys) key.fill(0);
    throw error;
  } finally {
    masterKey.fill(0);
  }
}

function checkpointPath(directory, spec) {
  return join(directory, `${spec.stem}-checkpoint.json`);
}

function readCheckpoint(directory, spec, files, initialized, key) {
  const bytes = readPrivateFile(checkpointPath(directory, spec), { optional: true });
  if (!bytes) {
    if (initialized || files.length) throw new Error('审计检查点缺失');
    return null;
  }
  try {
    const { mac, version, base, head, pending } = JSON.parse(bytes.toString('utf8'));
    const body = { version, base, head };
    if (spec === ANONYMOUS && Array.isArray(pending)) body.pending = pending;
    if (version === 1 && anchor(base) && anchor(head) && base.sequence <= head.sequence &&
        matchesSignature(mac, signature(key, 'checkpoint', body)) &&
        bytes.equals(Buffer.from(`${JSON.stringify({ ...body, mac })}\n`))) {
      return { base, head, pending: body.pending ?? [] };
    }
  } catch {
    // 日志校验错误不包含磁盘内容。
  }
  throw new Error('审计检查点校验失败');
}

function writeCheckpoint(directory, spec, { base, head }, key, pending = []) {
  const body = { version: 1, base, head };
  if (pending.length) body.pending = pending;
  const mac = signature(key, 'checkpoint', body);
  const value = `${JSON.stringify({ ...body, mac })}\n`;
  if (spec === ANONYMOUS && Buffer.byteLength(value) > ANONYMOUS_BYTES / 2) throw new Error('待归档的匿名审计过大');
  writePrivateFile(checkpointPath(directory, spec), value);
}

function readRow(bytes, expectedSequence, key, file, line, previousHash, indexedHash) {
  try {
    const { hash, ...body } = JSON.parse(bytes.toString('utf8'));
    const { sequence, prevHash, time } = body;
    if (sequence === expectedSequence && (previousHash === undefined || prevHash === previousHash) &&
        Number.isFinite(Date.parse(time)) && matchesSignature(hash, signature(key, 'record', body)) &&
        (indexedHash === undefined || Buffer.from(hash, 'hex').equals(indexedHash)) &&
        bytes.equals(Buffer.from(JSON.stringify({ ...body, hash })))) {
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
    const row = readRow(data.subarray(bytes, newline), end.sequence + 1, key, file, ++line, end.hash);
    end = { sequence: row.sequence, hash: row.hash };
    latestTime = Math.max(latestTime, Date.parse(row.time));
    day ??= row.time.slice(0, 10);
    onRecord?.(row, bytes, newline - bytes);
    bytes = newline + 1;
  }
  return { file, start, end, bytes, fileBytes: data.length, latestTime, day };
}

function inspect(directory, spec, initialized, key, buildIndex = false) {
  const files = readdirSync(directory).filter((name) => spec.file.test(name)).sort();
  const checkpoint = readCheckpoint(directory, spec, files, initialized, key);
  const { base, head } = checkpoint ?? { base: ZERO, head: ZERO };
  const pending = new Map((checkpoint?.pending ?? []).map((row) => [row.id, row]));
  const segments = [];
  const stale = [];
  let observed = base;
  let observedHead = sameAnchor(base, head);
  let unfinished;
  for (const file of files) {
    const sequence = Number(spec.file.exec(file)[1]);
    if (sequence <= base.sequence) {
      stale.push(file);
      continue;
    }
    if (sequence !== observed.sequence + 1) throw new Error(`审计分段缺失或顺序无效（${file}）`);
    const data = readPrivateFile(join(directory, file));
    const index = buildIndex ? createIndex() : null;
    const segment = parseSegment(data, file, observed, key, (row, offset, size) => {
      if (sameAnchor(row, head)) observedHead = true;
      pending.delete(row.id);
      if (index) addIndexRow(index, row, offset, size);
    });
    if (segment.bytes === 0 || segment.bytes !== segment.fileBytes) {
      if (!observedHead || file !== files.at(-1)) throw new Error(`审计分段被截断（${file}）`);
      unfinished = segment;
    }
    if (segment.bytes) segments.push({ ...segment, index });
    observed = segment.end;
  }
  if (!observedHead) throw new Error('审计记录与最近检查点不一致');
  return { checkpoint, base, observed, segments, stale, unfinished, pending: [...pending.values()] };
}

function readDenialCheckpoint(directory, initialized, key) {
  const path = checkpointPath(directory, AUTHENTICATED);
  const bytes = readPrivateFile(path, { optional: true });
  if (!bytes) {
    if (initialized) throw new Error('已认证拒绝记录检查点缺失');
    return null;
  }
  try {
    if (bytes.length > DENIAL_CHECKPOINT_BYTES) throw new Error();
    const { mac, ...body } = JSON.parse(bytes.toString('utf8'));
    if (body.version !== 1 || !Number.isSafeInteger(body.minute) || !Array.isArray(body.accounts) ||
        body.accounts.length > DENIAL_ACCOUNT_LIMIT || !matchesSignature(mac, signature(key, 'checkpoint', body)) ||
        !bytes.equals(Buffer.from(`${JSON.stringify({ ...body, mac })}\n`))) throw new Error();
    const subjects = new Set();
    for (const { subject, base, history, pending } of body.accounts) {
      if (typeof subject !== 'string' || !subject || subjects.has(subject) || !anchor(base) ||
          !Array.isArray(history) || !Array.isArray(pending) || pending.length > DENIAL_GROUP_LIMIT + DENIAL_TYPES.size) {
        throw new Error();
      }
      subjects.add(subject);
      let previous = base;
      let size = 0;
      for (const row of history) {
        const value = Buffer.from(JSON.stringify(row));
        readRow(value, previous.sequence + 1, key, AUTHENTICATED.stem, previous.sequence + 1, previous.hash);
        if (denialSubject(row) !== subject || !DENIAL_TYPES.has(row.type)) throw new Error();
        previous = row;
        size += value.length + 1;
      }
      if (size > DENIAL_HISTORY_BYTES || new Map(pending).size !== pending.length ||
          pending.some(([group, row]) => typeof group !== 'string' || denialSubject(row) !== subject ||
            !DENIAL_TYPES.has(row.type) || Math.floor(Date.parse(row.time) / MINUTE) !== body.minute ||
            !Number.isSafeInteger(row.details?.count) || row.details.count < 1)) throw new Error();
    }
    return body;
  } catch {
    throw new Error('已认证拒绝记录检查点校验失败');
  }
}

export function verifyAudit(config) {
  return withAuditKeys(config, (keys, masterKey) => {
    try {
      const state = readStateSnapshot(config.dataDir, masterKey)?.state;
      const [main, anonymous] = [MAIN, ANONYMOUS].map((spec, index) => {
        const chain = inspect(config.dataDir, spec, state?.[spec.flag] === true, keys[index]);
        if (chain.unfinished) throw new Error(`发现未完成的审计写入（${chain.unfinished.file}）`);
        return chain;
      });
      const result = { records: main.observed.sequence - main.base.sequence, lastSequence: main.observed.sequence };
      if (anonymous.checkpoint) {
        result.anonymousRecords = anonymous.observed.sequence - anonymous.base.sequence + anonymous.pending.length;
        result.anonymousLastSequence = anonymous.observed.sequence;
      }
      const denied = readDenialCheckpoint(config.dataDir, state?.[AUTHENTICATED.flag] === true, keys[2]);
      if (denied) result.denialRecords = denied.accounts.reduce((total, { history, pending }) =>
        total + history.length + pending.length, 0);
      return result;
    } finally {
      for (const key of keys) key.fill(0);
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
  if (types.some((type) => !TYPE_CODES.has(type))) throw invalidQuery('type');
  const sinceMs = since ? Date.parse(since) : -Infinity;
  if (Number.isNaN(sinceMs)) throw invalidQuery('since');
  const scope = typeof restrictedUser === 'string' ? { username: restrictedUser } : restrictedUser;
  if (scope !== null && (!scope || typeof scope.username !== 'string')) throw new TypeError('查询操作记录须指定账户权限');
  return { scope, user, deviceId, types: new Set(types), cutoff: Math.max(sinceMs, cutoff) };
}

function associatedAccount(subjects, scope) {
  return subjects?.find((subject) => scope.id ? subject.uid === scope.id : subject.user === scope.username);
}

function matchesRow(row, { scope, user, deviceId, types, cutoff }) {
  if (row.timestamp < cutoff || (deviceId && row.deviceId !== deviceId) || (types.size && !types.has(row.type))) return false;
  if (scope && user && user !== scope.username) return false;
  if (scope && row.subjects?.length) return Boolean(associatedAccount(row.subjects, scope));
  if (scope && (row.uid && scope.id ? row.uid !== scope.id : row.user !== scope.username)) return false;
  return !user || row.user === user || row.subjects?.some((subject) => subject.user === user);
}

function publicRecord({ sequence, prevHash, hash, uid, subjects, bucket, ...body }, scope = null) {
  if (scope && subjects?.length) {
    const account = associatedAccount(subjects, scope);
    const { error } = body.details;
    body.details = { account: account.user, route: account.route, count: account.count, ...(error ? { error } : {}) };
  } else if (subjects?.length === 1) {
    body.details = { ...body.details, account: subjects[0].user };
  } else if (subjects?.length) {
    body.details = { ...body.details, accounts: subjects.map(({ user, count }) => ({ account: user, count })) };
  }
  return body;
}

function csvValue(value) {
  let cell = value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/^(?:[\t\r\n]|\s*[-=+@－＝＋＠])/u.test(cell)) cell = `'${cell}`;
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

function createIndex() {
  // 每条使用固定字节索引。正文留在分段里，只在进入返回页或导出时读取。
  return {
    data: Buffer.alloc(0), count: 0, values: [null], dictionary: new Map(), subjects: new Map(),
    devices: new Map(), types: new Map(), names: new Map(), actors: new Map(), legacy: new Map(),
    earliest: Infinity, latest: -Infinity, ordered: true, order: null,
  };
}

function bump(counter, key) {
  if (key) counter.set(key, (counter.get(key) ?? 0) + 1);
}

function intern(index, value) {
  if (!value) return 0;
  if (index.dictionary.has(value)) return index.dictionary.get(value);
  const code = index.values.push(value) - 1;
  index.dictionary.set(value, code);
  return code;
}

function addIndexRow(index, row, offset, size) {
  const entry = index.count * INDEX_BYTES;
  if (entry === index.data.length) {
    const next = Buffer.alloc(Math.max(8 * INDEX_BYTES, index.data.length * 2));
    index.data.copy(next);
    index.data = next;
  }
  const timestamp = Date.parse(row.time);
  index.ordered &&= timestamp >= index.latest;
  index.earliest = Math.min(index.earliest, timestamp);
  index.latest = Math.max(index.latest, timestamp);
  index.data.writeDoubleLE(timestamp, entry);
  index.data.writeUInt32LE(offset, entry + 8);
  index.data.writeUInt32LE(size, entry + 12);
  index.data.writeUInt32LE(intern(index, row.uid), entry + 16);
  index.data.writeUInt32LE(intern(index, row.user), entry + 20);
  index.data.writeUInt32LE(intern(index, row.deviceId), entry + 24);
  index.data.writeUInt8(TYPE_CODES.get(row.type) ?? 0, entry + 28);
  Buffer.from(row.hash, 'hex').copy(index.data, entry + 32);
  bump(index.devices, row.deviceId);
  bump(index.types, row.type);
  bump(index.names, row.user);
  bump(index.actors, row.uid);
  if (!row.uid) bump(index.legacy, row.user);
  if (row.subjects?.length) {
    index.subjects.set(index.count, row.subjects);
    for (const subject of row.subjects) {
      intern(index, subject.uid);
      intern(index, subject.user);
      bump(index.actors, subject.uid);
    }
    for (const name of new Set(row.subjects.map((subject) => subject.user))) bump(index.names, name);
  }
  index.count++;
  index.order = null;
}

function indexRow(index, number) {
  const entry = number * INDEX_BYTES;
  const { data, values } = index;
  return {
    timestamp: data.readDoubleLE(entry), uid: values[data.readUInt32LE(entry + 16)],
    user: values[data.readUInt32LE(entry + 20)], deviceId: values[data.readUInt32LE(entry + 24)],
    type: TYPES[data[entry + 28] - 1], subjects: index.subjects.get(number),
  };
}

function capturedOrder(index) {
  if (index.ordered) return null;
  index.order ??= Array.from({ length: index.count }, (_, number) => number).sort((left, right) =>
    index.data.readDoubleLE(left * INDEX_BYTES) - index.data.readDoubleLE(right * INDEX_BYTES) || left - right);
  return index.order;
}

function canMatch({ index }, filters) {
  const { scope, user, deviceId, types, cutoff } = filters;
  return index.latest >= cutoff && (!deviceId || index.devices.has(deviceId)) &&
    (!user || index.names.has(user)) && (!scope || index.names.has(scope.username) || index.actors.has(scope.id)) &&
    (!types.size || [...types].some((type) => index.types.has(type)));
}

function countInView(view) {
  const { segment: { index }, filters, count } = view;
  const { scope, user, deviceId, types, cutoff } = filters;
  const dimensions = Number(Boolean(scope)) + Number(Boolean(user)) + Number(Boolean(deviceId)) + Number(Boolean(types.size));
  if (index.earliest >= cutoff && dimensions <= 1) {
    if (scope?.id) return (index.actors.get(scope.id) ?? 0) + (index.legacy.get(scope.username) ?? 0);
    if (scope || user) return index.names.get(scope?.username ?? user) ?? 0;
    if (deviceId) return index.devices.get(deviceId) ?? 0;
    if (types.size) return [...types].reduce((total, type) => total + (index.types.get(type) ?? 0), 0);
    return count;
  }
  let total = 0;
  for (const _ of matchingIndex(view, filters)) total++;
  return total;
}

function* matchingIndex(view, filters) {
  const { segment, count, order } = view;
  for (let i = count - 1; i >= 0; i--) {
    const number = order?.[i] ?? i;
    const row = indexRow(segment.index, number);
    if (row.timestamp < filters.cutoff) break;
    if (matchesRow(row, filters)) yield { view, number, time: row.timestamp, order: segment.start.sequence + number + 1 };
  }
}

function newer(left, right) {
  return left.time > right.time || (left.time === right.time && left.order > right.order);
}

function* mergeRows(iterators) {
  const heap = [];
  function add(cursor) {
    const { value, done } = cursor.next();
    if (done) return;
    let slot = heap.length;
    while (slot > 0) {
      const parent = Math.floor((slot - 1) / 2);
      if (!newer(value, heap[parent].value)) break;
      heap[slot] = heap[parent];
      slot = parent;
    }
    heap[slot] = { value, cursor };
  }
  for (const iterator of iterators) add(iterator);
  while (heap.length) {
    const { value, cursor } = heap[0];
    yield value;
    const tail = heap.pop();
    if (heap.length) {
      let slot = 0;
      while (2 * slot + 1 < heap.length) {
        let child = 2 * slot + 1;
        if (child + 1 < heap.length && newer(heap[child + 1].value, heap[child].value)) child++;
        if (!newer(heap[child].value, tail.value)) break;
        heap[slot] = heap[child];
        slot = child;
      }
      heap[slot] = tail;
    }
    add(cursor);
  }
}

function readIndexedRow(directory, item, captured) {
  const { chain, segment } = item.view;
  const { number } = item;
  const entry = number * INDEX_BYTES;
  const { data } = segment.index;
  const offset = data.readUInt32LE(entry + 8);
  const length = data.readUInt32LE(entry + 12);
  let bytes;
  if (captured) {
    bytes = captured.subarray(offset, offset + length + 1);
  } else {
    bytes = Buffer.allocUnsafe(length + 1);
    const fd = openSync(join(directory, segment.file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || (info.mode & 0o7777) !== 0o600 || info.size !== segment.bytes ||
          readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) throw new Error('审计分段发生变化');
    } finally {
      closeSync(fd);
    }
  }
  if (bytes.length !== length + 1 || bytes[length] !== 10) throw new Error('审计记录被截断');
  return readRow(bytes.subarray(0, length), item.order, chain.key, segment.file, number + 1, undefined,
    data.subarray(entry + 32, entry + INDEX_BYTES));
}

function routeName(value) {
  return typeof value === 'string' && value.length <= 96 &&
    (/^[A-Z]{2,9} \/[A-Za-z0-9_./:-]*$/.test(value) || ['HTTP 未匹配入口', 'WS 未匹配入口'].includes(value)) ? value : 'HTTP 未匹配入口';
}

function makeDraft(event, now) {
  const { type, user, uid, ip, deviceId, deviceName, summary, ok = true, details } = event;
  if (!TYPE_CODES.has(type)) throw new TypeError('未知的审计事件类型');
  return {
    id: randomUUID(), time: new Date(now).toISOString(), user: text(user, 128) || null,
    uid: text(uid, 128) || null, ip: text(ip, 128), type, deviceId: text(deviceId, 128) || null,
    deviceName: text(deviceName, 256) || null, summary: text(summary, 512), ok: ok === true, details: sanitizeDetails(details),
  };
}

function denialCategory(event) {
  const error = event.details?.error;
  return event.type === 'denied' && DENIAL_CODES.has(error) ? error : event.type;
}

function sourceAddress(value) {
  if (typeof value !== 'string' || value.length > 128) return '';
  const address = value.split('%', 1)[0];
  const kind = isIP(address);
  if (!kind) return '';
  if (kind === 4) return address;
  return new URL('http://[' + address + ']').hostname.slice(1, -1);
}

function denialSubject({ uid, user }) {
  const id = text(uid, 128);
  const username = text(user, 32);
  return id ? `id:${id}` : username ? `name:${username}` : null;
}

function openAuthenticatedDenials(directory, store, key, retention, packRow) {
  const { flag } = AUTHENTICATED;
  let initialized = store.state[flag] === true;
  const saved = readDenialCheckpoint(directory, initialized, key);
  let minute = saved?.minute ?? -Infinity;
  let lastSaved = minute;
  let dirty = false;
  const accounts = new Map(saved?.accounts.map(({ subject, base, history, pending }) => [
    subject, { base, history, pending: new Map(pending) },
  ]));

  function advance(now) {
    const next = Math.floor(now / MINUTE);
    if (next <= minute) return;
    minute = next;
    for (const [subject, account] of accounts) {
      const { pending, history } = account;
      if (pending.size) {
        let previous = history.at(-1) ?? account.base;
        for (const draft of pending.values()) {
          const { row } = packRow(draft, previous, { key, byteLimit: DENIAL_HISTORY_BYTES });
          history.push(row);
          previous = row;
        }
        pending.clear();
        dirty = true;
      }
      const sizes = history.map(row => Buffer.byteLength(JSON.stringify(row)) + 1);
      let space = sizes.reduce((sum, bytes) => sum + bytes, 0);
      let remove = 0;
      while (remove < history.length &&
        (space > DENIAL_HISTORY_BYTES || Date.parse(history[remove].time) < now - retention)) {
        space -= sizes[remove++];
      }
      if (remove) {
        const { sequence, hash } = history[remove - 1];
        account.base = { sequence, hash };
        history.splice(0, remove);
        dirty = true;
      }
      if (!history.length) accounts.delete(subject);
    }
  }

  function register(subject) {
    const known = accounts.get(subject);
    if (known) {
      accounts.delete(subject);
      accounts.set(subject, known);
      return known;
    }
    // 只有新主体会与最久未记录的主体竞争空间，同一账号的来源再多也只用自己的配额。
    if (accounts.size >= DENIAL_ACCOUNT_LIMIT) accounts.delete(accounts.keys().next().value);
    const account = { base: ZERO, history: [], pending: new Map() };
    accounts.set(subject, account);
    return account;
  }

  function remember(event, subject) {
    const now = Date.now();
    advance(now);
    const time = Math.max(now, minute * MINUTE);
    const { pending } = register(subject);
    const category = denialCategory(event);
    const route = routeName(event.details?.route);
    const ip = sourceAddress(event.ip);
    const deviceId = text(event.deviceId, 128);
    const phase = text(event.details?.phase, 32).match(/^[a-z.]{1,32}$/)?.[0] ?? '';
    const kind = text(event.details?.kind, 16).match(/^[a-z]{1,16}$/)?.[0] ?? '';
    const candidateAction = event.details?.action;
    const action = route === 'POST /api/devices/:id/power' && typeof candidateAction === 'string' &&
      /^[a-z-]{1,24}$/.test(candidateAction) ? candidateAction : '';
    const summary = text(event.summary, 64) || ANONYMOUS_SUMMARY[event.type];
    const group = JSON.stringify([category, route, ip, deviceId, phase, kind, summary, ...(action ? [action] : [])]);
    const overflow = pending.size >= DENIAL_GROUP_LIMIT && !pending.has(group);
    const bucket = overflow ? event.type : group;
    let row = pending.get(bucket);
    if (row) {
      const count = Math.min(row.details.count + 1, Number.MAX_SAFE_INTEGER);
      row = { ...row, time: new Date(Math.max(time, Date.parse(row.time))).toISOString(), details: { ...row.details, count } };
    } else {
      const details = overflow ? { route: 'HTTP 未匹配入口', overflow: true } : {
        route, ...(event.type === 'denied' ? { error: category === 'denied' ? 'other' : category } : {}),
        ...(phase ? { phase } : {}), ...(kind ? { kind } : {}), ...(action ? { action } : {}),
      };
      row = makeDraft({
        type: event.type, uid: event.uid, user: text(event.user, 32), ip: overflow ? '' : ip,
        deviceId: overflow ? null : deviceId, deviceName: overflow ? null : text(event.deviceName, 80),
        summary: overflow ? ANONYMOUS_SUMMARY[event.type] : summary, ok: false, details: { ...details, count: 1 },
      }, time);
    }
    pending.set(bucket, row);
    dirty = true;
    return publicRecord(row);
  }

  return {
    remember,
    rows() {
      return [...accounts.values()].flatMap(({ history, pending }) => [...history, ...pending.values()]);
    },
    flush(now, closing = false) {
      advance(now);
      if (!dirty || (!closing && minute === lastSaved)) return;
      const body = {
        version: 1, minute, accounts: [...accounts].map(([subject, { base, history, pending }]) => ({
          subject, base, history, pending: [...pending],
        })),
      };
      const mac = signature(key, 'checkpoint', body);
      const value = `${JSON.stringify({ ...body, mac })}\n`;
      if (Buffer.byteLength(value) > DENIAL_CHECKPOINT_BYTES) throw new Error('已认证拒绝记录检查点超过限额');
      writePrivateFile(checkpointPath(directory, AUTHENTICATED), value);
      if (!initialized) {
        store.update(draft => { draft[flag] = true; });
        initialized = true;
      }
      lastSaved = minute;
      dirty = false;
    },
  };
}

function bucketKey(category, ip, overflow = false) {
  return category + '\0' + (overflow ? 'overflow' : ip);
}

function bucketDetails(group) {
  const { row, count, routes, subjects } = group;
  const details = { ...row.details, count };
  if (routes.size > 1) details.routes = [...routes].map(([route, hits]) => ({ route, count: hits }));
  return { ...row, details, subjects: [...subjects.values()].map((subject) => ({ ...subject })) };
}

function pendingEntries(rows, filters) {
  return rows.map((row, index) => ({ row, time: Date.parse(row.time), order: Number.MAX_SAFE_INTEGER - rows.length + index }))
    .filter(({ row, time }) => matchesRow({ ...row, timestamp: time }, filters))
    .sort((left, right) => right.time - left.time || right.order - left.order);
}

export function openAudit(config, store) {
  if (OPEN_STORES.has(store)) throw new Error('审计存储已经打开');
  const directory = config.dataDir;
  const maxBytes = config.auditMaxBytes ?? 32 * 1024 * 1024;
  const retentionDays = config.auditRetentionDays ?? 365;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 512 || !Number.isFinite(retentionDays) || retentionDays <= 0) {
    throw new Error('审计大小或保留期限配置无效');
  }
  const retention = retentionDays * DAY;

  return withAuditKeys(config, (keys) => {
    const chains = [MAIN, ANONYMOUS].map((spec, index) => {
      const key = keys[index];
      const initialized = store.state[spec.flag] === true;
      const loaded = inspect(directory, spec, initialized, key, true);
      const byteLimit = spec === MAIN ? maxBytes : ANONYMOUS_BYTES / 2;
      return {
        ...loaded, spec, key, byteLimit, initialized, keep: spec === MAIN ? retention : Math.min(retention, 7 * DAY),
        segmentLimit: Math.min(4 * 1024 * 1024, Math.floor(byteLimit / 4)),
        anchors: { base: loaded.base, head: loaded.observed },
        bytes: loaded.segments.reduce((total, segment) => total + segment.bytes, 0),
      };
    });
    const [main, anonymousChain] = chains;
    const windows = new Map();
    let latestMinute = -Infinity;
    const authenticatedDenials = openAuthenticatedDenials(directory, store, keys[2], retention, packRow);
    let failed = false;
    let closed = false;
    let exporting;

    function fail(error) {
      if (!failed) logOperationalEvent('audit.write_failed', { error });
      failed = true;
    }

    function assertWritable() {
      if (closed || failed) throw unavailable();
      try {
        void store.state;
      } catch {
        throw unavailable();
      }
    }

    function setAnchors(chain, anchors, pending = chain.pending) {
      writeCheckpoint(directory, chain.spec, anchors, chain.key, pending);
      chain.anchors = anchors;
      chain.pending = pending;
    }

    function ensureChain(chain) {
      if (chain.initialized) return;
      if (!chain.checkpoint) setAnchors(chain, chain.anchors);
      store.update((draft) => { draft[chain.spec.flag] = true; });
      chain.initialized = true;
    }

    function discard(files) {
      if (!files.length) return;
      for (const file of files) rmSync(join(directory, file), { force: true });
      syncDirectory(directory);
    }

    function releaseExport(snapshot) {
      if (exporting !== snapshot) return;
      exporting = undefined;
      try {
        discard([...snapshot.pending.values()].filter((view) => view.retiredBytes).map(({ segment }) => segment.file));
      } catch (error) {
        fail(error);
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

    function prune(chain, now, incoming = 0) {
      let count = 0;
      let remaining = chain.bytes;
      for (const segment of chain.segments) {
        if (segment.latestTime >= now - chain.keep && remaining + incoming <= chain.byteLimit) break;
        remaining -= segment.bytes;
        count++;
      }
      if (count) {
        // 先持久化新的起点，断电后可以清除磁盘上仍留着的旧段。
        setAnchors(chain, { base: chain.segments[count - 1].end, head: chain.anchors.head });
        const removable = [];
        for (const segment of chain.segments.splice(0, count)) {
          const pending = exporting?.pending.get(segment.file);
          if (pending) {
            pending.retiredBytes = segment.bytes;
            exporting.retiredBytes += segment.bytes;
          } else removable.push(segment.file);
        }
        discard(removable);
        chain.bytes = remaining;
      }
      if (chain === main && exporting && chain.bytes + exporting.retiredBytes + incoming > chain.byteLimit) {
        stopExport();
        assertWritable();
      }
    }

    function packRow(draft, previous, chain) {
      const sequence = previous.sequence + 1;
      if (!Number.isSafeInteger(sequence)) throw new Error('审计记录序号超出范围');
      const body = { ...draft, sequence, prevHash: previous.hash };
      let hash = signature(chain.key, 'record', body);
      let row = { ...body, hash };
      let value = Buffer.from(JSON.stringify(row) + '\n');
      if (value.length > Math.min(chain.byteLimit, 16 * 1024)) {
        const { operationId, phase, outcome, object, method, action, status } = body.details;
        body.details = { truncated: true, operationId, phase, outcome, object, method, action, status };
        hash = signature(chain.key, 'record', body);
        row = { ...body, hash };
        value = Buffer.from(JSON.stringify(row) + '\n');
      }
      if (value.length > chain.byteLimit) throw new Error('审计记录超过已配置的大小上限');
      return { row, value };
    }

    function appendRecords(chain, drafts) {
      if (!drafts.length) return;
      ensureChain(chain);
      for (let cursor = 0; cursor < drafts.length;) {
        const day = drafts[cursor].time.slice(0, 10);
        let previous = chain.anchors.head;
        const first = packRow(drafts[cursor], previous, chain);
        let current = chain.segments.at(-1);
        const appendToLast = current?.day === day && current.bytes + first.value.length <= chain.segmentLimit;
        const limit = Math.max(first.value.length, chain.segmentLimit - (appendToLast ? current.bytes : 0));
        const group = [first];
        let length = first.value.length;
        previous = first.row;
        for (; cursor + group.length < drafts.length;) {
          const draft = drafts[cursor + group.length];
          if (draft.time.slice(0, 10) !== day) break;
          const next = packRow(draft, previous, chain);
          if (length + next.value.length > limit) break;
          group.push(next);
          length += next.value.length;
          previous = next.row;
        }
        prune(chain, Date.now(), length);
        current = chain.segments.at(-1);
        if (!current || current.day !== day || current.bytes + length > chain.segmentLimit) {
          const file = chain.spec.stem + '.' + String(first.row.sequence).padStart(16, '0') + '.jsonl';
          current = { file, start: chain.anchors.head, bytes: 0, latestTime: -Infinity, day, index: createIndex() };
          chain.segments.push(current);
        }
        append(directory, current.file, group.length === 1 ? first.value : Buffer.concat(group.map(({ value }) => value), length), current.bytes);
        const head = { sequence: previous.sequence, hash: previous.hash };
        const pending = chain.pending.filter((draft) => !group.some(({ row }) => row.id === draft.id));
        setAnchors(chain, { base: chain.anchors.base, head }, pending);
        for (const { row, value } of group) {
          addIndexRow(current.index, row, current.bytes, value.length - 1);
          current.bytes += value.length;
          current.latestTime = Math.max(current.latestTime, Date.parse(row.time));
        }
        current.end = head;
        chain.bytes += length;
        cursor += group.length;
      }
    }

    function windowFor(minute) {
      latestMinute = Math.max(latestMinute, minute);
      if (windows.has(minute)) return windows.get(minute);
      // 一秒检查一次，正常只有当前窗口和等待刷新的上一窗口。
      if (windows.size >= 2) return [...windows.values()].at(-1);
      const window = { minute, groups: new Map() };
      windows.set(minute, window);
      return window;
    }

    function bindBucket(row) {
      const window = windowFor(row.bucket.minute);
      const key = bucketKey(row.bucket.category, row.ip, row.bucket.overflow);
      if (window.groups.has(key)) return window.groups.get(key);
      const { count, routes, ...details } = row.details;
      const group = {
        row: { ...row, details }, count: count ?? 0,
        routes: new Map(routes?.map(({ route, count: hits }) => [route, hits]) ?? [[details.route, count ?? 0]]),
        subjects: new Map(row.subjects?.map((subject) => [subject.uid, { ...subject }]) ?? []),
      };
      window.groups.set(key, group);
      return group;
    }

    function rememberAnonymous(event) {
      assertWritable();
      if (!DENIAL_TYPES.has(event.type)) throw new TypeError('匿名审计事件类型无效');
      const now = Date.now();
      const window = windowFor(Math.max(latestMinute, Math.floor(now / MINUTE)));
      const category = denialCategory(event);
      const route = routeName(event.details?.route);
      const ip = sourceAddress(event.ip);
      const overflow = window.groups.size >= ANONYMOUS_GROUP_LIMIT && !window.groups.has(bucketKey(category, ip));
      const key = bucketKey(category, ip, overflow);
      let group = window.groups.get(key);
      if (!group) {
        const phase = text(event.details?.phase, 32);
        group = bindBucket({
          ...makeDraft({
            type: event.type, ip: overflow ? '' : ip, summary: ANONYMOUS_SUMMARY[event.type], ok: false,
            details: { route, ...(event.type === 'denied' ? { error: category === 'denied' ? 'other' : category } : {}),
              ...(phase ? { phase } : {}) },
          }, window.minute * MINUTE),
          bucket: { minute: window.minute, category, overflow },
        });
      }
      group.count++;
      if (group.routes.has(route) || group.routes.size < BUCKET_DETAIL_LIMIT) group.routes.set(route, (group.routes.get(route) ?? 0) + 1);
      const uid = text(event.uid, 64);
      const user = text(event.user, 32);
      if (!overflow && uid && user && (group.subjects.has(uid) || group.subjects.size < BUCKET_DETAIL_LIMIT)) {
        if (!group.subjects.has(uid)) group.subjects.set(uid, { uid, user, route, count: 0 });
        group.subjects.get(uid).count++;
      }
    }

    function rememberDenial(event) {
      assertWritable();
      if (!DENIAL_TYPES.has(event.type)) throw new TypeError('拒绝审计事件类型无效');
      const subject = denialSubject(event);
      if (!subject) return rememberAnonymous(event);
      return authenticatedDenials.remember(event, subject);
    }

    function currentBuckets() {
      return [...windows.values()].flatMap(({ groups }) => [...groups.values()].map(bucketDetails));
    }

    function persistQueues(now) {
      const cutoff = Math.max(latestMinute, Math.floor(now / MINUTE));
      const ready = [];
      for (const [minute, { groups }] of windows) {
        if (minute >= cutoff) continue;
        ready.push(...[...groups.values()].map(bucketDetails));
        windows.delete(minute);
      }
      appendRecords(anonymousChain, ready);
    }

    for (const chain of chains) {
      if (chain.unfinished) recoverTail(directory, chain.unfinished);
      if (chain === main || chain.checkpoint) {
        ensureChain(chain);
        if (chain.checkpoint && (!sameAnchor(chain.anchors.head, chain.checkpoint.head) ||
            chain.pending.length !== chain.checkpoint.pending.length)) setAnchors(chain, chain.anchors);
      }
      discard(chain.stale);
      prune(chain, Date.now());
    }
    for (const row of anonymousChain.pending) bindBucket(row);
    const removeWriteGuard = store.setWriteGuard(assertWritable);
    const timer = setInterval(() => {
      if (closed || failed) return;
      try {
        const now = Date.now();
        persistQueues(now);
        authenticatedDenials.flush(now);
        for (const chain of chains) prune(chain, now);
      } catch (error) {
        fail(error);
      }
    }, 1_000);
    timer.unref();
    OPEN_STORES.add(store);

    function viewsFor(filters, now) {
      return chains.flatMap((chain) => {
        const current = { ...filters, cutoff: Math.max(filters.cutoff, now - chain.keep) };
        return chain.segments.filter((segment) => canMatch(segment, current)).map((segment) => ({
          chain, segment, bytes: segment.bytes, count: segment.index.count, order: capturedOrder(segment.index), filters: current,
        }));
      });
    }

    function rowsInMemory(filters) {
      return pendingEntries([...authenticatedDenials.rows(), ...currentBuckets()], filters);
    }

    function fetchRow(item, data) {
      try {
        return item.row ?? readIndexedRow(directory, item, data);
      } catch (error) {
        fail(error);
        throw unavailable();
      }
    }

    function startExport(params) {
      assertWritable();
      const now = Date.now();
      const filters = filterParams(params, null, now - retention);
      if (exporting) {
        throw new ApiError(429, 'rate_limited', '已有操作记录正在导出，请稍后重试。', { retryAfterSec: 1 });
      }
      const views = viewsFor(filters, now);
      const anonData = new Map();
      try {
        // 匿名链固定为很小的独立空间，复制后无需占用写盘配额。
        for (const view of views.filter(({ chain }) => chain === anonymousChain)) {
          anonData.set(view.segment.file, readSnapshotBytes(directory, { file: view.segment.file, bytes: view.bytes }));
        }
      } catch (error) {
        fail(error);
        throw unavailable();
      }
      const memory = rowsInMemory(filters);
      const snapshot = {
        pending: new Map(views.filter(({ chain }) => chain === main).map((view) => [view.segment.file, view])),
        retiredBytes: 0,
      };
      const cache = new Map();

      function* exportView(view) {
        yield* matchingIndex(view, view.filters);
        if (view.retiredBytes) {
          discard([view.segment.file]);
          snapshot.retiredBytes -= view.retiredBytes;
        }
        snapshot.pending.delete(view.segment.file);
        cache.delete(view.segment.file);
      }

      async function* lines() {
        yield COLUMNS.join(',') + '\r\n';
        try {
          const cursors = views.map((view) => exportView(view));
          cursors.push(memory.values());
          for (const item of mergeRows(cursors)) {
            if (snapshot.stream.destroyed) return;
            assertWritable();
            let data;
            if (item.view) {
              const { segment, bytes } = item.view;
              data = anonData.get(segment.file) ?? cache.get(segment.file);
              if (!data) {
                // 只在读取下一分段时让出执行机会，句柄在写出前关闭。
                await setImmediate();
                if (snapshot.stream.destroyed) return;
                data = readSnapshotBytes(directory, { file: segment.file, bytes });
                if (cache.size === 2) cache.delete(cache.keys().next().value);
                cache.set(segment.file, data);
              }
            }
            const row = publicRecord(fetchRow(item, data));
            yield COLUMNS.map((column) => csvValue(row[column])).join(',') + '\r\n';
          }
        } catch (error) {
          if (snapshot.stream.destroyed) return;
          fail(error);
          throw unavailable();
        } finally {
          cache.clear();
          anonData.clear();
        }
      }
      snapshot.stream = Readable.from(lines(), { objectMode: false, highWaterMark: 16 * 1024 });
      snapshot.stream.once('close', () => releaseExport(snapshot));
      exporting = snapshot;
      return snapshot.stream;
    }

    return {
      assertWritable,
      record(event) {
        assertWritable();
        if (DENIAL_TYPES.has(event.type)) return rememberDenial(event);
        const row = makeDraft(event, Date.now());
        try {
          appendRecords(main, [row]);
        } catch (error) {
          fail(error);
          throw unavailable();
        }
        return publicRecord(row);
      },
      denial: rememberDenial,
      anonymous: rememberAnonymous,
      query(params, restrictedUser) {
        assertWritable();
        const now = Date.now();
        const page = positiveParam(params, 'page', 1);
        const pageSize = Math.min(100, positiveParam(params, 'pageSize', 15));
        const filters = filterParams(params, restrictedUser, now - retention);
        const offset = (page - 1) * pageSize;
        const memory = rowsInMemory(filters);
        const views = viewsFor(filters, now);
        const total = memory.length + views.reduce((sum, view) => sum + countInView(view), 0);
        const items = [];
        if (offset < total) {
          const cursors = views.map((view) => matchingIndex(view, view.filters));
          cursors.push(memory.values());
          let skipped = 0;
          for (const item of mergeRows(cursors)) {
            if (skipped++ < offset) continue;
            items.push(structuredClone(publicRecord(fetchRow(item), filters.scope)));
            if (items.length === pageSize) break;
          }
        }
        return { items, page, pageSize, total };
      },
      csv: startExport,
      close() {
        if (closed) return;
        let failure;
        try {
          if (!failed) {
            const now = Date.now();
            persistQueues(now);
            authenticatedDenials.flush(now, true);
            const pending = currentBuckets();
            if (pending.length || anonymousChain.pending.length) {
              ensureChain(anonymousChain);
              setAnchors(anonymousChain, anonymousChain.anchors, pending);
            }
          }
        } catch (error) {
          fail(error);
          failure = unavailable();
        } finally {
          closed = true;
          clearInterval(timer);
          stopExport();
          removeWriteGuard();
          for (const key of keys) key.fill(0);
          OPEN_STORES.delete(store);
        }
        if (failure) throw failure;
      },
    };
  });
}
