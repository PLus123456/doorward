import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { ApiError } from './errors.mjs';
import { requestWsman, requestAmtStorage } from './amt/transport.mjs';
import { readConsent, invokeConsent } from './amt/client.mjs';
import { AdvancedRequestError, containsPassword, parseAdvancedMessage } from './relay/advanced.mjs';
import { openRedirection } from './relay/redirection.mjs';

const ticketPath = '/api/stream-tickets';
const upgradePath = '/api/stream';
const ticketUrl = /^\/api\/stream\?ticket=([A-Za-z0-9_-]{43})$/;
const kinds = new Map([
  ['desktop', '远程桌面'], ['terminal', '串口终端'], ['media', '镜像'], ['advanced', '高级控制台'],
]);
const closeInfo = new Map([
  ['user', [1000, '连接已关闭。']],
  ['denied', [4401, '没有权限，或登录已过期。']],
  ['auth', [4403, 'AMT 不认存着的账号密码。']],
  ['timeout', [4408, '连接超时。']],
  ['busy', [4409, '这项功能正在使用中。']],
  ['disabled', [4410, '设备未开启这项功能。']],
  ['unreachable', [4422, '无法连接设备，或连接已断开。']],
  ['kicked', [4423, '连接已被断开。']],
  ['error', [1011, '连接发生错误。']],
]);
const defaultLimits = {
  ticketMs: 30000, connectTimeoutMs: 10000, consentTimeoutMs: 120000,
  idleTimeoutMs: 300000, maxPerUser: 4, maxPerDevice: 4, maxPayload: 1024 * 1024,
};
const maxBufferedBytes = 4 * 1024 * 1024;
const maxPendingTickets = 2048;
const maxPendingPerUser = 12;
const maxStreams = 128;

function relayLimits(settings) {
  const limits = {};
  for (const [key, fallback] of Object.entries(defaultLimits)) {
    const value = settings?.[key] ?? fallback;
    if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647 ||
        (key === 'maxPayload' && value > maxBufferedBytes)) throw new Error(`无效的中继配置 ${key}。`);
    limits[key] = value;
  }
  return limits;
}

function canUse(role, kind) {
  return role === 'admin' || (role === 'operator' && kind !== 'advanced');
}

function ticketHash(ticket) {
  return createHash('sha256').update(ticket).digest('base64url');
}

function invalidTicket() {
  return new ApiError(401, 'unauthenticated', '流连接票据已失效，请重新连接。');
}

function forbidden() {
  return new ApiError(403, 'forbidden', '当前账户没有权限打开这项连接。');
}

function missing() {
  return new ApiError(404, 'not_found', '没有找到这项内容。');
}

function busy() {
  return new ApiError(409, 'busy', '已经达到连接数限制，或这项功能正在使用中。');
}

function safeError(error) {
  return error instanceof ApiError ? error : new ApiError(500, 'internal', '服务器未能打开连接。');
}

function rejectUpgrade(socket, error) {
  if (socket.destroyed) return;
  const { status, code, message } = safeError(error);
  const payload = Buffer.from(JSON.stringify({ error: code, message }));
  const headers = Buffer.from([
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}`,
    'Connection: close', 'Content-Type: application/json; charset=utf-8',
    'Cache-Control: no-store', 'X-Content-Type-Options: nosniff',
    `Content-Length: ${payload.length}`, '', '',
  ].join('\r\n'));
  socket.end(Buffer.concat([headers, payload]));
  socket.destroySoon();
}

function closeKind(error) {
  switch (error?.code) {
    case 'amt_auth_failed': return 'auth';
    case 'device_unreachable': return 'unreachable';
    case 'busy': return 'busy';
    case 'host_not_allowed':
    case 'forbidden':
    case 'not_found':
    case 'unauthenticated': return 'denied';
    default: return 'error';
  }
}

function sameEndpoint(left, right) {
  return ['host', 'port', 'tls', 'socketPath', 'username'].every((key) => left[key] === right[key]);
}

export function createRelay(runtime) {
  const limits = relayLimits(runtime.config.relay);
  const tickets = new Map();
  const streams = new Set();
  const websocket = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: limits.maxPayload });
  const upgradeContexts = new WeakMap();
  let stopping;

  function destination(deviceId, kind) {
    return runtime.devices.destination(deviceId, kind === 'advanced' ? 'wsman' : 'redirection');
  }

  function issueTicket(ctx) {
    if (ctx.path !== ticketPath || ctx.method !== 'POST') return false;
    const { deviceId, kind } = ctx.body;
    if (ctx.query.size || Object.keys(ctx.body).length !== 2 ||
        typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(deviceId) || !kinds.has(kind)) {
      throw new ApiError(422, 'validation', '请提供有效的设备编号和连接类型。');
    }
    if (!canUse(ctx.user.role, kind)) throw forbidden();
    const now = Date.now();
    let userTickets = 0;
    for (const [key, ticket] of tickets) {
      if (ticket.expiresAt <= now) tickets.delete(key);
      else if (ticket.userId === ctx.user.id) userTickets++;
    }
    if (tickets.size >= maxPendingTickets || userTickets >= maxPendingPerUser) {
      throw new ApiError(429, 'rate_limited', '待使用的连接票据过多，请稍后再试。', { retryAfterSec: Math.ceil(limits.ticketMs / 1000) });
    }
    destination(deviceId, kind);
    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = now + limits.ticketMs;
    tickets.set(ticketHash(ticket), { deviceId, kind, userId: ctx.user.id, sessionId: ctx.session.id,
      origin: ctx.origin, expiresAt });
    ctx.send(200, { ticket, expiresAt: new Date(expiresAt).toISOString() });
    return true;
  }

  function takeTicket(ctx) {
    const presented = ticketUrl.exec(ctx.req.url)?.[1];
    if (!presented) throw invalidTicket();
    const key = ticketHash(presented);
    const ticket = tickets.get(key);
    if (!ticket || ticket.expiresAt <= Date.now() || ticket.userId !== ctx.user.id ||
        ticket.sessionId !== ctx.session.id || ticket.origin !== ctx.origin) throw invalidTicket();
    tickets.delete(key);
    return ticket;
  }

  function checkCapacity(ticket) {
    let perUser = 0;
    let perDevice = 0;
    for (const stream of streams) {
      if (stream.userId === ticket.userId) perUser++;
      if (stream.deviceId === ticket.deviceId) {
        perDevice++;
        if (ticket.kind !== 'advanced' && stream.kind === ticket.kind) throw busy();
      }
    }
    if (streams.size >= maxStreams || perUser >= limits.maxPerUser || perDevice >= limits.maxPerDevice) throw busy();
  }

  function logUpgradeDenial(req, error, ctx = null, device = null) {
    const details = { error: safeError(error).code };
    if (ctx) ctx.audit('denied', '流连接升级遭到拒绝。', false, details, device);
    else runtime.audit.record({ type: 'denied', ok: false, summary: '流连接升级遭到拒绝。',
      ip: req.socket.remoteAddress ?? '', user: null, details });
  }

  websocket.on('wsClientError', (_error, socket, req) => {
    const failure = new ApiError(400, 'validation', 'WebSocket 握手无效。');
    const context = upgradeContexts.get(req);
    try { logUpgradeDenial(req, failure, context?.ctx, context?.device); }
    finally { rejectUpgrade(socket, failure); }
  });

  async function upgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    const deadline = setTimeout(() => socket.destroy(), limits.connectTimeoutMs);
    deadline.unref();
    try {
      if (req.url?.split('?', 1)[0] !== upgradePath) {
        const failure = missing();
        try { logUpgradeDenial(req, failure); } finally { rejectUpgrade(socket, failure); }
        return;
      }
      let ctx;
      try {
        ctx = await runtime.upgradeContext(req);
      } catch (error) {
        // 身份、来源及传输校验的拒绝由核心路由记入审计。
        rejectUpgrade(socket, error);
        return;
      }
      if (socket.destroyed) return;
      let device;
      try {
        if (stopping) throw new ApiError(503, 'internal', '服务正在停止。');
        if (req.headers['sec-websocket-protocol'] !== undefined) {
          throw new ApiError(400, 'validation', 'WebSocket 子协议无效。');
        }
        const ticket = takeTicket(ctx);
        if (!canUse(ctx.user.role, ticket.kind)) throw forbidden();
        checkCapacity(ticket);
        const { id, name } = destination(ticket.deviceId, ticket.kind);
        device = { id, name };
        upgradeContexts.set(req, { ctx, device });
        websocket.handleUpgrade(req, socket, head, (ws) => startStream(ws, ctx, ticket, device));
      } catch (error) {
        try { logUpgradeDenial(req, error, ctx, device); } finally { rejectUpgrade(socket, error); }
      }
    } finally {
      clearTimeout(deadline);
    }
  }

  function startStream(ws, ctx, ticket, device) {
    const { userId, sessionId, deviceId, kind } = ticket;
    const label = kinds.get(kind);
    const id = randomUUID();
    const startedAt = Date.now();
    const controller = new AbortController();
    let lastActivity = startedAt;
    let phase = kind === 'advanced' ? 'ready' : 'opening';
    let deadline = startedAt + limits.connectTimeoutMs;
    let bytesIn = 0;
    let bytesOut = 0;
    let registered = false;
    let recorded = false;
    let connectionNoted = false;
    let closing = false;
    let redirection;
    let slowSince;
    let consentTarget;
    let cancelConsent = false;
    let pending;
    let attempts = 0;
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const live = { userId, deviceId, kind, close, done };

    function auditDenial(error) {
      try { ctx.audit('denied', '流请求遭到拒绝。', false, { error, kind }, device); }
      catch { close('error'); }
    }

    function currentConsentTarget() {
      const target = runtime.devices.destination(deviceId, 'wsman');
      if (consentTarget && !sameEndpoint(target, consentTarget)) throw forbidden();
      return target;
    }

    async function cleanup() {
      try {
        await pending;
        if (cancelConsent) {
          cancelConsent = false;
          await invokeConsent({ resolveTarget: currentConsentTarget, action: 'cancel' });
        }
      } catch {
        // 主连接已经结束，设备无法接收取消请求时依靠 AMT 的同意超时。
      } finally {
        streams.delete(live);
        resolveDone();
      }
    }

    function close(reason, actor) {
      if (closing) return;
      closing = true;
      if (!closeInfo.has(reason)) reason = 'error';
      clearInterval(watch);
      controller.abort();
      redirection?.close();
      if (registered) runtime.active.remove(id);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(...closeInfo.get(reason));
      }
      if (ws.readyState === WebSocket.CLOSING) {
        const terminate = setTimeout(() => ws.terminate(), 500);
        terminate.unref();
        ws.once('close', () => clearTimeout(terminate));
      }
      try {
        if (recorded) ctx.audit('session.end', `结束${label}连接。`, reason === 'user' || reason === 'kicked', {
          kind, reason, durationMs: Math.max(0, Date.now() - startedAt), bytesIn, bytesOut,
          ...(actor ? { closedBy: actor.user, closedFrom: actor.ip } : {}),
        }, device);
      } catch {
        // 即使审计存储不可写，也需要完成连接回收。
      } finally {
        void cleanup();
      }
    }

    function authorize() {
      if (closing) return false;
      try {
        runtime.audit.assertWritable();
        const current = runtime.identity.validateSession(sessionId)?.user;
        if (current?.id === userId && !current.mustChangePassword && !current.mustEnrollTotp && canUse(current.role, kind)) return true;
        close('denied');
      } catch {
        close('error');
      }
      return false;
    }

    function checkProgress() {
      if (!authorize()) return;
      const now = Date.now();
      if (phase !== 'ready' ? now >= deadline : now - lastActivity >= limits.idleTimeoutMs) {
        close('timeout');
        return;
      }
      if (ws.bufferedAmount + (redirection?.bufferedAmount ?? 0) > 128 * 1024) {
        slowSince ??= now;
        if (now - slowSince >= limits.connectTimeoutMs) close('timeout');
      } else {
        slowSince = null;
      }
    }

    function send(data, binary, count = true) {
      if (closing || ws.readyState !== WebSocket.OPEN) return;
      const length = Buffer.byteLength(data);
      if (ws.bufferedAmount + length > maxBufferedBytes) {
        close('timeout');
        return;
      }
      ws.send(data, { binary }, (error) => { if (error) close('error'); });
      if (count) {
        bytesIn += length;
        lastActivity = Date.now();
      }
    }

    function noteConnection() {
      if (connectionNoted) return;
      runtime.devices.noteConnection(deviceId, new Date().toISOString());
      connectionNoted = true;
    }

    function startRedirection() {
      if (!authorize()) return;
      const target = destination(deviceId, kind);
      phase = 'opening';
      deadline = Date.now() + limits.connectTimeoutMs;
      redirection = openRedirection({ kind, target, maxBufferedBytes,
        onReady: () => {
          if (!authorize()) return;
          noteConnection();
          phase = 'ready';
          lastActivity = Date.now();
          send(JSON.stringify({ state: 'ready' }), false, false);
        },
        onData: (data) => send(data, true), onClose: close,
      });
    }

    function run(operation) {
      pending = Promise.resolve().then(() => { if (!closing) return operation(); }).catch((error) => close(closeKind(error)));
      const work = pending;
      void work.then(() => { if (pending === work) pending = null; });
    }

    async function prepareDesktop() {
      const { password, ...endpoint } = currentConsentTarget();
      consentTarget = endpoint;
      const resolveTarget = currentConsentTarget;
      const { required, state } = await readConsent({ resolveTarget, signal: controller.signal });
      if (!authorize()) return;
      if (required === 'none' || required === 'unknown' || state === 3 || state === 4) {
        startRedirection();
        return;
      }
      if (state === 2) {
        close('busy');
        return;
      }
      cancelConsent = true;
      const result = await invokeConsent({ resolveTarget, action: 'start', signal: controller.signal });
      if (result !== 0) {
        cancelConsent = false;
        close('error');
        return;
      }
      if (!authorize()) return;
      phase = 'consent';
      deadline = Date.now() + limits.consentTimeoutMs;
      send(JSON.stringify({ state: 'consent' }), false, false);
    }

    function inputConsent(data, binary) {
      let request;
      if (!binary && data.length <= 64) {
        try { request = JSON.parse(data.toString('utf8')); } catch {}
      }
      if (pending || !request || typeof request !== 'object' || Object.keys(request).length !== 1 ||
          typeof request.consentCode !== 'string' || !/^\d{6}$/.test(request.consentCode)) {
        auditDenial('validation');
        close('denied');
        return;
      }
      run(async () => {
        const result = await invokeConsent({ resolveTarget: currentConsentTarget,
          action: 'submit', code: request.consentCode, signal: controller.signal });
        if (result === 0) cancelConsent = false;
        if (!authorize()) return;
        if (result === 0) startRedirection();
        else if (++attempts >= 3) close('denied');
        else send(JSON.stringify({ state: 'consent', message: '设备没有接受这组同意码，请重试。' }), false, false);
      });
    }

    function inputAdvanced(data, binary) {
      if (pending) {
        auditDenial('busy');
        close('denied');
        return;
      }
      let request;
      try {
        if (binary) throw new AdvancedRequestError(400, 'validation');
        request = parseAdvancedMessage(data, runtime.config.allowDestructiveOperations === true);
      } catch (error) {
        if (!(error instanceof AdvancedRequestError)) throw error;
        auditDenial(error.code);
        send(JSON.stringify({ status: error.status, body: '' }), false);
        return;
      }
      bytesOut += data.length;
      lastActivity = Date.now();
      run(async () => {
        const passwords = new Set();
        const resolveTarget = () => {
          const target = destination(deviceId, kind);
          if (target.password) passwords.add(target.password);
          return target;
        };
        const signal = controller.signal;
        const reply = request.storage
          ? await requestAmtStorage({ ...request.storage, resolveTarget, signal })
          : await requestWsman({ body: request.body, resolveTarget, signal });
        if (!authorize()) return;
        noteConnection();
        if (containsPassword(reply.body, passwords, !request.storage)) {
          auditDenial('sensitive_reply');
          send(JSON.stringify({ status: 502, body: '' }), false);
          return;
        }
        const encoding = request.storage?.operation === 'read' ? 'base64' : 'utf8';
        const body = request.storage && (request.storage.method !== 'GET' || reply.status !== 200)
          ? '' : reply.body.toString(encoding);
        const amtVersion = reply.serverVersion;
        send(JSON.stringify({ status: reply.status, body,
          ...(!request.storage && typeof amtVersion === 'string' && /^\d+(?:\.\d+){1,4}$/.test(amtVersion) ? { amtVersion } : {}),
        }), false);
      });
    }

    const watch = setInterval(checkProgress, Math.max(20, Math.min(1000, limits.connectTimeoutMs, limits.idleTimeoutMs)));
    watch.unref();
    ws.once('close', (code) => close(code === 1000 || code === 1001 ? 'user' : 'error'));
    ws.on('error', (error) => {
      if (error.code?.startsWith('WS_ERR_')) auditDenial('validation');
      close('error');
    });
    ws.on('message', (data, binary) => {
      if (!authorize()) return;
      try {
        if (kind === 'advanced') inputAdvanced(data, binary);
        else if (phase === 'consent') inputConsent(data, binary);
        else if (binary && phase === 'ready' && redirection.forward(data)) {
          bytesOut += data.length;
          lastActivity = Date.now();
        } else {
          auditDenial('validation');
          close('denied');
        }
      } catch {
        close('error');
      }
    });
    streams.add(live);
    try {
      runtime.active.add({ id, kind, user: ctx.user.username, deviceId, deviceName: device.name,
        since: new Date(startedAt).toISOString(), ip: ctx.ip }, { userId, sessionId, close });
      registered = true;
      ctx.audit('session.start', `开始${label}连接。`, true, { kind }, device);
      recorded = true;
      if (kind === 'desktop') run(prepareDesktop);
      else if (kind !== 'advanced') startRedirection();
    } catch (error) {
      close(closeKind(error));
    }
  }

  function close() {
    if (stopping) return stopping;
    tickets.clear();
    const active = [...streams];
    stopping = Promise.all([new Promise((resolve) => websocket.close(resolve)), ...active.map((link) => link.done)]);
    for (const link of active) link.close('error');
    return stopping;
  }

  return { handle: issueTicket, upgrade, close };
}
