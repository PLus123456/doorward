import { ApiError } from './errors.mjs';
import { AmtError } from './amt/transport.mjs';
import { startSharedRead } from './device-reads.mjs';

const unknown = {
  reachable: null,
  power: { state: 'unknown', checkedAt: null },
  amtVersion: null,
  overview: null,
  overviewError: null,
  powerCapabilities: null,
  error: null,
  readAt: 0,
  overviewReadAt: null,
};

const errors = {
  device_unreachable: [502, '连不上这台 AMT。'],
  amt_auth_failed: [502, 'AMT 不认存着的账号密码。'],
  amt_error: [502, 'AMT 返回了错误。'],
  not_available: [409, '现在的状态下不能做这个动作。'],
};

const watchPeriodMs = 30_000;
const watchIntervalMs = 2_000;
const overviewCacheMs = 30_000;
const pollConcurrency = 4;

export function isAmtAuthenticationFailure(error) {
  return error instanceof AmtError && error.code === 'amt_auth_failed';
}

export function amtApiError(error) {
  if (error instanceof ApiError) return error;
  const code = error instanceof AmtError && Object.hasOwn(errors, error.code) ? error.code : 'amt_error';
  const [status, message] = errors[code];
  return new ApiError(status, code, message);
}

function failed(previous, error, readAt, overviewReadAt) {
  return {
    ...unknown,
    reachable: false,
    power: previous.power,
    amtVersion: previous.amtVersion,
    overviewError: error.message,
    error,
    readAt,
    overviewReadAt,
  };
}

export function createDeviceStatus({
  find, list, client, storeAuthenticationPause, onAuthenticationRejected, pollIntervalMs = 30_000, now = Date.now,
}) {
  const cache = new Map();
  const pending = new Map();
  const watchedUntil = new Map();
  const paused = new Map();
  const authGenerations = new Map();
  const authError = new ApiError(502, 'amt_auth_failed', errors.amt_auth_failed[1]);
  let timer;
  let closed = false;

  function stillCurrent(row) {
    const saved = find(row.id);
    return !!saved && saved.connectionRevision === row.connectionRevision;
  }

  function authenticationError(row) {
    const saved = find(row.id);
    if (!saved || saved.connectionRevision !== row.connectionRevision) return null;
    const pausedInMemory = paused.has(row.id) && paused.get(row.id) === row.connectionRevision;
    return saved.authProbePaused || pausedInMemory ? authError : null;
  }

  function reference(row) {
    return { id: row.id, revision: row.connectionRevision, authGeneration: authGenerations.get(row.id) ?? 0 };
  }

  function rejectAuthentication(row, authGeneration) {
    if (!stillCurrent(row) || authGeneration !== reference(row).authGeneration || authenticationError(row)) return;
    paused.set(row.id, row.connectionRevision);
    try {
      storeAuthenticationPause(row, true);
    } catch {
      // 即使暂时不能写盘，也要在本进程停止使用被拒的凭据。
    }
    onAuthenticationRejected(row.id);
  }

  function current(row) {
    const entry = cache.get(row.id);
    const saved = entry && entry.revision === row.connectionRevision ? entry.status : unknown;
    return authenticationError(row) ? failed(saved, authError, saved.readAt, saved.overviewReadAt) : saved;
  }

  async function read(row, powerOnly, retryAuthentication, signal, revalidate) {
    const attempt = { ...reference(row), retryAuthentication };
    try {
      const result = await client.probe(attempt, { powerOnly, signal, revalidate });
      revalidate();
      signal.throwIfAborted();
      if (retryAuthentication && stillCurrent(row)) {
        if (authenticationError(row)) {
          try {
            storeAuthenticationPause(row, false);
            paused.delete(row.id);
          } catch {
            throw new ApiError(503, 'internal', '暂时无法保存设备连接状态。');
          }
        }
        // 人工测试已确认这份凭据可用。更早发出的请求不能再次暂停它。
        authGenerations.set(row.id, attempt.authGeneration + 1);
      }
      const previous = current(row);
      if (authenticationError(row)) return previous;
      const readAt = now();
      const overview = powerOnly ? {
        overview: previous.overview,
        overviewError: previous.error ? null : previous.overviewError,
        overviewReadAt: previous.error ? null : previous.overviewReadAt,
      } : {
        overview: result.overview,
        overviewError: result.overviewError,
        overviewReadAt: readAt,
      };
      const inexactPower = powerOnly && result.powerState === 'unknown' && previous.power.checkedAt !== null;
      const requestedStates = result.powerCapabilities?.requestedStates;
      return {
        reachable: true,
        power: inexactPower ? previous.power : { state: result.powerState, checkedAt: new Date(readAt).toISOString() },
        amtVersion: result.amtVersion ?? previous.amtVersion,
        ...overview,
        powerCapabilities: powerOnly ? {
          ...previous.powerCapabilities,
          ...(requestedStates ? { requestedStates } : {}),
        } : result.powerCapabilities,
        error: null,
        readAt,
      };
    } catch (error) {
      revalidate();
      signal.throwIfAborted();
      if (isAmtAuthenticationFailure(error)) rejectAuthentication(row, attempt.authGeneration);
      const readAt = now();
      const previous = current(row);
      return failed(previous, amtApiError(error), readAt, powerOnly ? previous.overviewReadAt : readAt);
    }
  }

  function statusKey(row) {
    return `${row.id}:${row.connectionRevision}`;
  }

  async function refresh(row, { powerOnly = false, retryAuthentication = false, signal, revalidate } = {}) {
    revalidate?.();
    signal?.throwIfAborted();
    if (closed) throw new ApiError(502, 'device_unreachable', '服务正在关闭。');
    if (!stillCurrent(row)) {
      const error = new ApiError(409, 'not_available', '设备设置已变更，请重新操作。');
      return failed(unknown, error, now(), null);
    }
    const rejected = authenticationError(row);
    if (rejected && !retryAuthentication) return current(row);
    const key = statusKey(row);
    const existing = pending.get(key);
    if (existing) {
      const { job } = existing;
      const adequate = !existing.powerOnly && (!retryAuthentication || existing.retryAuthentication);
      if (job.aborted) await job.done;
      else if (powerOnly || adequate) return job.join(signal, revalidate);
      // 完整读取等待正在进行的后台快查，再开始读取详细信息。
      else await job.join(signal, revalidate);
      return refresh(row, { powerOnly, retryAuthentication, signal, revalidate });
    }
    const job = startSharedRead(async (readSignal, revalidateSubscribers) => {
      const status = await read(row, powerOnly, retryAuthentication, readSignal, revalidateSubscribers);
      if (!readSignal.aborted && stillCurrent(row)) cache.set(row.id, { revision: row.connectionRevision, status });
      return status;
    }, () => pending.delete(key));
    pending.set(key, { job, powerOnly, retryAuthentication });
    return job.join(signal, revalidate);
  }

  function tick() {
    const slots = pollConcurrency - pending.size;
    if (slots <= 0) return;
    const time = now();
    for (const [id, until] of watchedUntil) {
      if (until <= time) watchedUntil.delete(id);
    }
    const due = list().filter(row => {
      const interval = watchedUntil.has(row.id) ? Math.min(watchIntervalMs, pollIntervalMs) : pollIntervalMs;
      return !authenticationError(row) && time - current(row).readAt >= interval && !pending.has(statusKey(row));
    });
    due.sort((a, b) => current(a).readAt - current(b).readAt);
    for (const row of due.slice(0, slots)) {
      // read() 将设备错误转成缓存状态。关闭时结束后台请求即可。
      void refresh(row, { powerOnly: true }).catch(() => {});
    }
  }

  return {
    current,
    refresh,
    reference,
    authenticationError,
    rejectAuthentication,
    needsOverview(row) {
      if (authenticationError(row)) return false;
      const { overviewReadAt } = current(row);
      return overviewReadAt === null || now() - overviewReadAt >= overviewCacheMs;
    },
    clear(id) {
      cache.delete(id);
      watchedUntil.delete(id);
      paused.delete(id);
      authGenerations.delete(id);
    },
    watch(row) {
      if (stillCurrent(row)) watchedUntil.set(row.id, now() + watchPeriodMs);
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
      const running = Array.from(pending.values(), ({ job }) => job);
      for (const job of running) job.abort(new ApiError(502, 'device_unreachable', '服务正在关闭。'));
      await Promise.all(running.map(job => job.done));
    },
  };
}
