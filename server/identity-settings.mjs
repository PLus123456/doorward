import { isIP } from 'node:net';
import { auditStateChange } from './audit-operation.mjs';
import { normalizeWebhookUrl, webhookMarkerUrl } from './config.mjs';
import { ApiError } from './errors.mjs';
import { formatAllowedTargets } from './targets.mjs';

const minute = 60_000;
const defaults = Object.freeze({
  idleTimeoutMin: 30,
  maxSessionHours: 12,
  maxLoginFailures: 5,
  lockoutMin: 15,
  requireTotp: true,
  notifyWebhookId: '',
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

export function bindLegacyWebhookSettings(settings, destinationId) {
  if (!Object.hasOwn(settings, 'notifyWebhookUrl')) return settings;
  const { notifyWebhookUrl, ...bound } = settings;
  if (bound.notifyWebhookId === undefined) {
    const target = normalizeWebhookUrl(notifyWebhookUrl);
    if (target) bound.notifyWebhookId = destinationId(target);
  }
  return bound;
}

export function migrateWebhookSettings(store, config) {
  const { settings } = store.state;
  const bound = bindLegacyWebhookSettings(settings, target => store.webhookDestinationId(target));
  const savedId = bound.notifyWebhookId;
  if (bound === settings && (savedId === undefined || savedId === '')) return;
  const target = config.webhookUrl;
  const id = target ? store.webhookDestinationId(target) : '';
  if (bound === settings && savedId === id) return;

  store.update(state => {
    delete state.settings.notifyWebhookUrl;
    if (id && savedId === id) state.settings.notifyWebhookId = id;
    else delete state.settings.notifyWebhookId;
  });
}

function validatePatch(body, target, webhookId, marker) {
  const fields = {};
  const patch = {};
  for (const key of Object.keys(body)) {
    if (key !== 'notifyWebhookUrl' && (key === 'notifyWebhookId' || !Object.hasOwn(defaults, key))) {
      fields.settings = '包含不支持的设置项。';
    }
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
    const value = body.notifyWebhookUrl;
    const url = normalizeWebhookUrl(value);
    if (url === '') patch.notifyWebhookId = '';
    else if (webhookId && (value === 'configured' || url === target || url === marker)) {
      patch.notifyWebhookId = webhookId;
    } else {
      fields.notifyWebhookUrl = webhookId
        ? '请使用当前服务器配置允许的通知地址，或关闭通知。'
        : '请先在服务器配置文件中设置通知地址。';
    }
  }
  if (Object.keys(fields).length) {
    throw new ApiError(422, 'validation', fields.notifyWebhookUrl ?? '请检查输入。', { fields });
  }
  return patch;
}

async function testWebhook(target) {
  if (!target) return { ok: false, message: '请先配置并启用通知。' };
  try {
    const response = await fetch(target, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'test', message: 'Doorward 测试通知' }),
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
  const target = config.webhookUrl;
  const webhookId = target ? store.webhookDestinationId(target) : '';
  const marker = webhookMarkerUrl + webhookId;

  const webhookEnabled = savedId => webhookId !== '' && savedId === webhookId;
  function asSettings(settings) {
    const { notifyWebhookId, ...visible } = settings;
    return { ...visible, notifyWebhookUrl: webhookEnabled(notifyWebhookId) ? marker : '' };
  }

  return {
    'GET /api/settings': ctx => {
      requireAdmin(ctx);
      ctx.send(200, asSettings(settingsOf(store.state)));
    },
    'PATCH /api/settings': ctx => {
      requireAdmin(ctx);
      const patch = validatePatch(ctx.body, target, webhookId, marker);
      const now = clock();
      const previous = settingsOf(store.state);
      const settings = { ...previous, ...patch };
      const previousVisible = asSettings(previous);
      const visible = asSettings(settings);
      const fields = Object.keys(visible).filter(key => visible[key] !== previousVisible[key]);
      const expired = [];
      const apply = () => store.update(state => {
        Object.assign(state.settings, patch);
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
      });
      const revokeExpired = () => {
        for (const id of expired) runtime.active?.revokeSession(id);
        if (settings.requireTotp && !previous.requireTotp) {
          for (const user of store.state.users) if (!user.totp) runtime.active?.revokeUser(user.id);
        }
      };
      if (fields.length) {
        // 通知设置只记是否变更，内部绑定也不进入日志。
        const changes = Object.fromEntries(fields.map(key => [key, key === 'notifyWebhookUrl'
          ? { changed: true } : { before: previousVisible[key], after: visible[key] }]));
        auditStateChange(ctx.audit.bind(ctx), {
          type: 'settings.update', summary: '修改系统设置', details: { fields, changes },
        }, apply, revokeExpired);
      } else {
        apply();
        revokeExpired();
      }
      ctx.send(200, visible);
    },
    'POST /api/settings/test-webhook': async ctx => {
      requireAdmin(ctx);
      ctx.send(200, await testWebhook(webhookEnabled(store.state.settings.notifyWebhookId) ? target : ''));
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
