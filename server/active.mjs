export function createActiveRegistry() {
  const entries = new Map();
  const listeners = new Set();
  function kick(id, reason = 'kicked', actor) {
    const entry = entries.get(id);
    if (!entry) return false;
    entry.close(reason, actor);
    return true;
  }
  function revoke(field, value) {
    for (const listener of listeners) if (listener[field] === value) listener.notify();
    for (const [id, entry] of entries) if (entry[field] === value) kick(id, 'denied');
  }
  return {
    add(record, owner) {
      if (entries.has(record.id)) throw new Error('连接编号重复。');
      entries.set(record.id, {record:{...record}, ...owner});
    },
    remove: id => entries.delete(id),
    list: () => Array.from(entries.values(), e => ({...e.record})),
    onRevocation({ userId, sessionId }, notify) {
      const listener = { userId, sessionId, notify };
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // 内部用户 ID 不随用户名复用，公共记录中只返回契约字段。
    owns: (id, userId) => entries.get(id)?.userId === userId,
    isMediaMounted: id => entries.get(id)?.isMediaMounted?.() === true,
    kick,
    revokeUser: id => revoke('userId', id),
    revokeSession: id => revoke('sessionId', id)
  };
}
