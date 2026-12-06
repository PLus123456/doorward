import { isIP } from 'node:net';
import { normalizeWebhookUrl } from './config.mjs';
import { ApiError } from './errors.mjs';
import { formatAllowedTargets } from './targets.mjs';

const minute = 60_000;
const defaults = Object.freeze({
  idleTimeoutMin: 30,
  maxSessionHours: 12,
  maxLoginFailures: 5,
  lockoutMin: 15,
  requireTotp: true,
  notifyWebhookUrl: '',
  defaultDesktopQuality: 'color64k',
});

const quality = new Set(['color64k', 'color256', 'gray']);
const numberFields = {
  idleTimeoutMin: { min: 1, max: 1440 },
  maxSessionHours: { min: 0.25, max: 168 },
  maxLoginFailures: { min: 1, max: 50, integer: true },
  lockoutMin: { min: 1, max: 1440 },
};

export function settingsOf(state) {
  return Object.fromEntries(Object.keys(defaults).map(key => [key, state.settings[key] ?? defaults[key]]));
}

export function expiresAt(session, settings) {
  return session.createdAt + settings.maxSessionHours * 60 * minute;
}

function webhookDestination(value, config) {
  const url = normalizeWebhookUrl(value);
  return url === '' || url === config.webhookUrl ? url : null;
}

function validatePatch(body, config) {
  const fields = {};
  const patch = {};
  for (const key of Object.keys(body)) {
    if (!Object.hasOwn(defaults, key)) fields.settings = '包含不支持的设置项。';
  }
  for (const [key, range] of Object.entries(numberFields)) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    const kind = range.integer ? '整数' : '数字';
    if (!Number.isFinite(value) || value < range.min || value > range.max || (range.integer && !Number.isInteger(value))) {
      fields[key] = `请输入 ${range.min} 到 ${range.max} 之间的${kind}。`;
    } else {
      patch[key] = value;
    }
  }
  if (Object.hasOwn(body, 'requireTotp')) {
    if (typeof body.requireTotp === 'boolean') patch.requireTotp = body.requireTotp;
    else fields.requireTotp = '请选择是否强制两步验证。';
  }
  if (Object.hasOwn(body, 'defaultDesktopQuality')) {
    if (quality.has(body.defaultDesktopQuality)) patch.defaultDesktopQuality = body.defaultDesktopQuality;
    else fields.defaultDesktopQuality = '请选择远程桌面默认画质。';
  }
  if (Object.hasOwn(body, 'notifyWebhookUrl')) {
    const url = webhookDestination(body.notifyWebhookUrl, config);
    if (url !== null) patch.notifyWebhookUrl = url;
    else fields.notifyWebhookUrl = '请填写服务器配置允许的完整通知地址，或留空。';
  }
  if (Object.keys(fields).length) {
    throw new ApiError(422, 'validation', fields.notifyWebhookUrl ?? '请检查输入。', { fields });
  }
  return patch;
}

async function testWebhook(config, url) {
  const target = webhookDestination(url, config);
  if (!target) return { ok: false, message: '请先保存服务器允许的通知地址。' };
  try {
    const response = await fetch(target, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'test', message: 'AMT 跳板机测试通知' }),
    });
    await response.body?.cancel();
    if (response.ok) return { ok: true, message: '测试通知已发送。' };
  } catch {
    // 通知地址和远端响应可能含私密参数。
  }
  return { ok: false, message: '通知地址未接受测试通知，请检查接收端。' };
}

export function createSettingsRoutes(runtime, requireAdmin) {
  const { store, config } = runtime;
  const clock = runtime.now ?? Date.now;

  return {
    'GET /api/settings': ctx => {
      requireAdmin(ctx);
      ctx.send(200, settingsOf(store.state));
    },
    'PATCH /api/settings': ctx => {
      requireAdmin(ctx);
      const patch = validatePatch(ctx.body, config);
      const now = clock();
      const { settings, fields, changes, expired, requireEnrollment } = store.update(state => {
        const previous = settingsOf(state);
        Object.assign(state.settings, patch);
        const settings = settingsOf(state);
        const expired = [];
        state.sessions = state.sessions.filter(session => {
          const wasLive = runtime.identity.sessionIsLive(session, previous, now);
          if (wasLive && session.id === ctx.session?.id) {
            // 保存设置本身算活动，新上限仍可使会话到期。
            session.lastSeenAt = Math.max(session.lastSeenAt, now);
          }
          const live = wasLive && runtime.identity.sessionIsLive(session, settings, now);
          if (!live) expired.push(session.id);
          return live;
        });
        const requireEnrollment = settings.requireTotp && !previous.requireTotp;
        const fields = Object.keys(patch).filter(key => settings[key] !== previous[key]);
        // 通知地址可能带私密路径或查询参数，只记录是否变更。
        const changes = Object.fromEntries(fields.map(key => {
          const change = key === 'notifyWebhookUrl' ? { changed: true } : { before: previous[key], after: settings[key] };
          return [key, change];
        }));
        return { settings, fields, changes, expired, requireEnrollment };
      });
      for (const id of expired) runtime.active?.revokeSession(id);
      if (requireEnrollment) {
        for (const user of store.state.users) if (!user.totp) runtime.active?.revokeUser(user.id);
      }
      if (fields.length) ctx.audit('settings.update', '修改系统设置', true, { fields, changes });
      ctx.send(200, settings);
    },
    'POST /api/settings/test-webhook': async ctx => {
      requireAdmin(ctx);
      ctx.send(200, await testWebhook(config, settingsOf(store.state).notifyWebhookUrl));
    },
    'GET /api/system': ctx => {
      requireAdmin(ctx);
      const host = isIP(config.host) === 6 ? `[${config.host}]` : config.host;
      ctx.send(200, {
        version: runtime.version, startedAt: runtime.startedAt, listen: `${host}:${config.port}`, https: ctx.https,
        allowedTargets: formatAllowedTargets(config.allowedTargets), dataDir: config.dataDir,
      });
    },
  };
}
