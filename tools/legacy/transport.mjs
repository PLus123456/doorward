const storageSegment = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,10}$/;

export function validStoragePath(path, allowFirmwareRead = false) {
  if (allowFirmwareRead && (path === 'index.htm' || path === 'logon.htm')) return true;
  const segments = path.split('/');
  return segments.length === 3 && segments.every((segment) => storageSegment.test(segment));
}

// 老固件用目录树，新固件用扁平数组。显示前校验类型和路径，保留用户文件名。
export function parseStorageListing(data) {
  let entries;
  try {
    entries = JSON.parse(data.replace(/[\u0000-\u001f]/g, '')).content;
  } catch {
    return null;
  }
  const list = Object.create(null);
  function add(vendor, app, name, item) {
    if (typeof vendor !== 'string' || typeof app !== 'string' || typeof name !== 'string') return;
    const path = vendor === '' && app === '' ? name : `${vendor}/${app}/${name}`;
    if (!validStoragePath(path, true)) return;
    const size = typeof item?.size === 'string' && /^\d+$/.test(item.size) ? Number(item.size) : item?.size;
    if (!Number.isSafeInteger(size) || size < 0) return;
    const directory = list[vendor] ??= Object.create(null);
    const files = directory[app] ??= Object.create(null);
    files[name] = { size, link: typeof item.link === 'string' ? item.link : '' };
  }

  if (Array.isArray(entries)) {
    for (const item of entries) add(item?.vendor ?? '', item?.app ?? '', item?.name, item);
  } else if (entries !== null && typeof entries === 'object') {
    for (const [vendor, directory] of Object.entries(entries)) {
      if (vendor === 'index.htm' || vendor === 'logon.htm') add('', '', vendor, directory);
      else if (directory && typeof directory === 'object') {
        for (const [app, files] of Object.entries(directory)) {
          if (files && typeof files === 'object') {
            for (const [name, file] of Object.entries(files)) add(vendor, app, name, file);
          }
        }
      }
    }
  } else {
    return null;
  }
  return list;
}

// 旧页面只能发 WS-Man 请求，或使用固定的 AMT 存储资源。
export function legacyFrame(body, path, method) {
  if (path === undefined && method === undefined) return { body };
  if (path === '/amt-storage/' && method === 'GET') {
    return { storage: { operation: 'list', segments: [] } };
  }
  if (typeof path !== 'string' || !path.startsWith('/amt-storage/')) return null;
  const append = method === 'PUT' && path.endsWith('?append=');
  const file = path.slice('/amt-storage/'.length, append ? -'?append='.length : undefined);
  if (!validStoragePath(file, method === 'GET')) return null;
  const segments = file.split('/');
  if (method === 'GET') return { storage: { operation: 'read', segments } };
  if (method === 'DELETE') return { storage: { operation: 'delete', segments } };
  if (method === 'PUT' && body.length <= 7000) {
    return { storage: { operation: 'write', segments, append, data: btoa(body) } };
  }
  return null;
}

const closedMessages = new Map([
  [4401, '会话已过期或高级控制台的权限已变更。'],
  [4403, 'AMT 拒绝了服务器保存的凭据。'],
  [4408, '高级控制台连接超时。'],
  [4409, '高级控制台连接数已达上限。'],
  [4410, '此设备未启用高级控制台。'],
  [4422, '无法连接到 AMT。'],
  [4423, '管理员已断开这条连接。'],
]);

// 保留上游协议栈使用的队列接口。每条高级连接同一时间只处理一条请求。
export function createLegacyComm({ deviceId, origin, onClosed, onSession, onTimeout, request = fetch, Socket = WebSocket }) {
  const comm = { PendingAjax: [], ActiveAjaxCount: 0, FailAllError: 0, amtVersion: null };
  const lifecycle = new AbortController();
  let socket;
  let opening = false;
  let active;

  function stop(message) {
    if (lifecycle.signal.aborted) return;
    lifecycle.abort();
    comm.FailAllError ||= 999;
    comm.PendingAjax.length = 0;
    active = null;
    comm.ActiveAjaxCount = 0;
    if (socket && socket.readyState < Socket.CLOSING) socket.close(message ? 4500 : 1000);
    if (message) onClosed(message);
  }

  async function open() {
    opening = true;
    const opts = { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: lifecycle.signal };
    try {
      const response = await request('/api/session', opts);
      if (!response.ok) {
        stop(closedMessages.get(4401));
        return;
      }
      const { csrfToken } = await response.json();
      if (typeof csrfToken !== 'string' || csrfToken.length === 0) throw new Error();
      const ticketResponse = await request('/api/stream-tickets', {
        ...opts,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ deviceId, kind: 'advanced' }),
      });
      if (!ticketResponse.ok) {
        const code = { 401: 4401, 403: 4401, 409: 4409, 429: 4409 }[ticketResponse.status];
        stop(closedMessages.get(code) ?? '无法为此设备打开高级控制台。');
        return;
      }
      const { ticket } = await ticketResponse.json();
      if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(ticket)) throw new Error();
      if (lifecycle.signal.aborted) return;
      const endpoint = new URL('/api/stream', origin);
      endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
      endpoint.searchParams.set('ticket', ticket);
      socket = new Socket(endpoint.href);
      socket.addEventListener('open', () => {
        if (lifecycle.signal.aborted) return;
        onSession?.(csrfToken);
        pump();
      }, { once: true });
      socket.addEventListener('message', receive);
      socket.addEventListener('close', (event) => {
        stop(closedMessages.get(event.code) ?? '高级控制台连接已关闭。');
      }, { once: true });
    } catch {
      stop('无法打开高级控制台连接。');
    }
  }

  function pump() {
    if (active || comm.PendingAjax.length === 0 || lifecycle.signal.aborted) return;
    if (!socket || socket.readyState !== Socket.OPEN) {
      if (!opening) void open();
      return;
    }
    active = comm.PendingAjax.shift();
    comm.ActiveAjaxCount = 1;
    try {
      socket.send(JSON.stringify(active.frame));
    } catch {
      stop('高级控制台连接已关闭。');
    }
  }

  function receive(event) {
    if (!active || lifecycle.signal.aborted) return;
    let response;
    let data;
    try {
      if (typeof event.data !== 'string') throw new Error();
      response = JSON.parse(event.data);
      if (!Number.isInteger(response?.status) || response.status < 100 || response.status > 599 || typeof response.body !== 'string') {
        throw new Error();
      }
      if (typeof response.amtVersion === 'string' && /^\d+(?:\.\d+){1,3}$/.test(response.amtVersion)) {
        comm.amtVersion = response.amtVersion;
      }
      data = active.frame.storage?.operation === 'read' && response.status === 200
        ? atob(response.body)
        : (response.body || null);
    } catch {
      stop('高级控制台返回了无效响应。');
      return;
    }
    const { callback, tag } = active;
    active = null;
    comm.ActiveAjaxCount = 0;
    if (response.status === 504 && onTimeout) queueMicrotask(onTimeout);
    try {
      callback(data, response.status, tag);
    } finally {
      pump();
    }
  }

  comm.PerformAjax = (body, callback, tag, priority, path, method) => {
    if (comm.FailAllError) return;
    const frame = legacyFrame(body || '', path, method);
    if (!frame) {
      queueMicrotask(() => { if (!comm.FailAllError) callback(null, 403, tag); });
      return;
    }
    const next = { frame, callback, tag };
    if (priority === 1) comm.PendingAjax.unshift(next);
    else comm.PendingAjax.push(next);
    pump();
  };
  comm.CancelAllQueries = (status) => {
    comm.FailAllError = status;
    stop();
  };
  return comm;
}
