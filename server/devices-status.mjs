import { ApiError } from './errors.mjs';
import { AmtError } from './amt/transport.mjs';

const unknown = {
  reachable: null,
  power: { state: 'unknown', checkedAt: null },
  amtVersion: null,
  overview: null,
  overviewError: null,
  powerCapabilities: null,
  error: null,
  readAt: 0,
};

const errors = {
  device_unreachable: [502, '连不上这台 AMT。'],
  amt_auth_failed: [502, 'AMT 不认存着的账号密码。'],
  amt_error: [502, 'AMT 返回了错误。'],
  not_available: [409, '现在的状态下不能做这个动作。'],
};

const watchPeriodMs = 30_000;
const watchIntervalMs = 2_000;
const pollConcurrency = 4;

export function amtApiError(error) {
  if (error instanceof ApiError) return error;
  const code = error instanceof AmtError && Object.hasOwn(errors, error.code) ? error.code : 'amt_error';
  const [status, message] = errors[code];
  return new ApiError(status, code, message);
}

export function deviceReference(row) {
  return { id: row.id, revision: row.connectionRevision };
}

export function createDeviceStatus({ find, list, client, pollIntervalMs = 30_000 }) {
  const cache = new Map();
  const pending = new Map();
  const watchedUntil = new Map();
  let timer;
  let closed = false;

  function current(row) {
    const entry = cache.get(row.id);
    return entry && entry.revision === row.connectionRevision ? entry.status : unknown;
  }

  async function read(row) {
    try {
      const result = await client.probe(deviceReference(row));
      const readAt = Date.now();
      return {
        reachable: true,
        power: { state: result.powerState, checkedAt: new Date(readAt).toISOString() },
        amtVersion: result.amtVersion,
        overview: result.overview,
        overviewError: result.overviewError,
        powerCapabilities: result.powerCapabilities,
        error: null,
        readAt,
      };
    } catch (error) {
      const safe = amtApiError(error);
      const previous = current(row);
      return {
        ...unknown,
        reachable: false,
        power: previous.power,
        amtVersion: previous.amtVersion,
        overviewError: safe.message,
        error: safe,
        readAt: Date.now(),
      };
    }
  }

  function stillCurrent(row) {
    const saved = find(row.id);
    return !!saved && saved.connectionRevision === row.connectionRevision;
  }

  function refresh(row) {
    const key = `${row.id}:${row.connectionRevision}`;
    const existing = pending.get(key);
    if (existing) return existing;
    if (closed) throw new ApiError(502, 'device_unreachable', '服务正在关闭。');
    const task = read(row).then(status => {
      if (stillCurrent(row)) cache.set(row.id, { revision: row.connectionRevision, status });
      return status;
    }).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  function tick() {
    const slots = pollConcurrency - pending.size;
    if (slots <= 0) return;
    const now = Date.now();
    for (const [id, until] of watchedUntil) {
      if (until <= now) watchedUntil.delete(id);
    }
    const due = list().filter(row => {
      const interval = watchedUntil.has(row.id) ? Math.min(watchIntervalMs, pollIntervalMs) : pollIntervalMs;
      return now - current(row).readAt >= interval && !pending.has(`${row.id}:${row.connectionRevision}`);
    });
    due.sort((a, b) => current(a).readAt - current(b).readAt);
    for (const row of due.slice(0, slots)) void refresh(row);
  }

  return {
    current,
    refresh,
    clear(id) {
      cache.delete(id);
      watchedUntil.delete(id);
    },
    watch(row) {
      if (stillCurrent(row)) watchedUntil.set(row.id, Date.now() + watchPeriodMs);
    },
    start() {
      if (closed || timer) return;
      timer = setInterval(tick, Math.min(pollIntervalMs, 1_000));
      timer.unref();
      tick();
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await Promise.allSettled(pending.values());
    },
  };
}
