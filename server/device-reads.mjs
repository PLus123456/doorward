import { ApiError } from './errors.mjs';

const maxPerUser = 3;
const maxPerDevice = 2;
const maxReads = 8;

// 同一个读取可以有多个调用方。最后一个离开时才取消上游。
export function startSharedRead(run, onComplete) {
  const controller = new AbortController();
  const subscribers = new Map();

  function revalidateSubscribers() {
    for (const revalidate of subscribers.values()) revalidate?.();
  }

  function finish(method, value) {
    revalidateSubscribers();
    onComplete();
    for (const deliver of subscribers.keys()) deliver(method, value);
  }

  const done = (async () => run(controller.signal, revalidateSubscribers))().then(
    result => finish('resolve', result),
    error => finish('reject', error),
  );

  return {
    done,
    get aborted() { return controller.signal.aborted; },
    abort(reason) { controller.abort(reason); },
    join(signal, revalidate) {
      return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        controller.signal.throwIfAborted();
        const settle = { resolve, reject };
        function deliver(method, value) {
          subscribers.delete(deliver);
          signal?.removeEventListener('abort', cancel);
          settle[method](value);
        }
        function cancel() {
          subscribers.delete(deliver);
          if (subscribers.size) {
            reject(signal.reason);
            return;
          }
          controller.abort();
          // 等待上游收尾再归还并发配额。
          void done.then(() => reject(signal.reason));
        }
        subscribers.set(deliver, revalidate);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    },
  };
}

function busy() {
  return new ApiError(429, 'rate_limited', '设备查询繁忙，请稍后再试。', { retryAfterSec: 1 });
}

function updateCount(counts, id, change) {
  const count = (counts.get(id) ?? 0) + change;
  if (count) counts.set(id, count);
  else counts.delete(id);
}

export function createDeviceReads() {
  const pending = new Map();
  const perUser = new Map();
  const perDevice = new Map();
  let closed = false;

  return {
    async read({ userId, row, kind, signal, revalidate }, run) {
      signal?.throwIfAborted();
      if (closed) throw new ApiError(502, 'device_unreachable', '服务正在关闭。');
      if ((perUser.get(userId) ?? 0) >= maxPerUser) throw busy();

      const key = JSON.stringify([row.id, row.connectionRevision, kind]);
      let job = pending.get(key);
      if (job?.aborted) throw busy();
      if (!job) {
        if (pending.size >= maxReads || (perDevice.get(row.id) ?? 0) >= maxPerDevice) throw busy();
        updateCount(perDevice, row.id, 1);
        job = startSharedRead(run, () => {
          pending.delete(key);
          updateCount(perDevice, row.id, -1);
        });
        pending.set(key, job);
      }

      updateCount(perUser, userId, 1);
      try {
        return await job.join(signal, revalidate);
      } finally {
        updateCount(perUser, userId, -1);
      }
    },

    async close() {
      closed = true;
      const running = Array.from(pending.values());
      for (const job of running) job.abort(new ApiError(502, 'device_unreachable', '服务正在关闭。'));
      await Promise.all(running.map(job => job.done));
    },
  };
}
