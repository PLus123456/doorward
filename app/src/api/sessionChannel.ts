const CHANNEL = 'amt-console-session';
const CHANGED = 'session-changed';

let channel: BroadcastChannel | undefined;

/** 正式模式的标签页共用会话 Cookie，只广播变动信号。 */
export function subscribeToSessionChanges(listener: () => void): () => void {
  if (typeof BroadcastChannel !== 'function') return () => {};

  let connection: BroadcastChannel;
  try {
    connection = new BroadcastChannel(CHANNEL);
  } catch {
    return () => {};
  }

  channel = connection;
  connection.onmessage = (event) => {
    if (event.data === CHANGED) listener();
  };
  return () => {
    if (channel === connection) channel = undefined;
    connection.close();
  };
}

export function announceSessionChange(): void {
  channel?.postMessage(CHANGED);
}
