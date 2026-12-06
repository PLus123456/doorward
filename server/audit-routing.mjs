import { ApiError } from './errors.mjs';

// 只输出表内的模板。路径参数、Origin 和查询字符串不进入操作记录。
const templatesByMethod = {
  GET: [
    '/api/session', '/api/account/sessions', '/api/devices', '/api/devices/:id',
    '/api/devices/:id/hardware', '/api/devices/:id/events', '/api/devices/:id/amt-audit',
    '/api/audit', '/api/audit/export.csv', '/api/active-sessions', '/api/users', '/api/settings', '/api/system',
  ],
  POST: [
    '/api/auth/login', '/api/auth/totp', '/api/auth/logout', '/api/session/touch', '/api/account/reauth',
    '/api/account/password', '/api/account/totp/setup', '/api/account/totp/enable', '/api/account/totp/disable',
    '/api/devices', '/api/devices/:id/test', '/api/devices/:id/power', '/api/users',
    '/api/users/:id/reset-password', '/api/users/:id/reset-totp', '/api/settings/test-webhook', '/api/stream-tickets',
  ],
  PATCH: ['/api/devices/:id', '/api/users/:id', '/api/settings'],
  DELETE: ['/api/devices/:id', '/api/users/:id', '/api/account/sessions/:id', '/api/active-sessions/:id'],
};
const routes = new Map();
for (const [method, templates] of Object.entries(templatesByMethod)) {
  routes.set(method, templates.map(template => ({
    name: method + ' ' + template,
    pattern: new RegExp('^' + template.replaceAll('.', '\\.').replace(':id', '[^/]+') + '$', 'u'),
  })));
}

function routeName(method, path, upgrade) {
  if (upgrade) return path === '/api/stream' ? 'WS /api/stream' : 'WS 未匹配入口';
  if ((method === 'GET' || method === 'HEAD') && (path === '/legacy' || path?.startsWith('/legacy/'))) {
    return method + ' /legacy/';
  }
  return routes.get(method)?.find(route => route.pattern.test(path))?.name;
}

export function recordDenial(audit, ctx, error, { upgrade = false, device, untrustedOrigin = false } = {}) {
  if (!(error instanceof ApiError)) return;
  const power = ctx.powerDenial?.error === error ? ctx.powerDenial : null;
  if (power?.recorded) return;
  const route = routeName(ctx.method, ctx.path, upgrade);
  const protectedRead = error.code === 'unauthenticated' && route && route !== 'GET /api/session';
  if (!power && !upgrade && !protectedRead && error.status !== 403 && error.code !== 'host_not_allowed') return;
  const target = power?.device ?? device;
  const event = {
    type: 'denied', ok: false,
    summary: power ? '电源操作未派发。' : upgrade ? '流连接升级遭到拒绝。' : '请求遭到拒绝。',
    uid: ctx.user?.id ?? null, user: ctx.user?.username ?? null, ip: ctx.ip,
    deviceId: target?.id ?? null, deviceName: target?.name ?? null,
    details: { route: route ?? 'HTTP 未匹配入口', error: power?.reason ?? error.code,
      ...(power ? { action: power.action } : {}) },
  };
  if (ctx.user && !untrustedOrigin) audit.denial(event);
  else audit.anonymous(event);
}
