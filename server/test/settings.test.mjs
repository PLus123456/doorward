import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseConfig } from '../config.mjs';
import { createSettingsRoutes, expiresAt } from '../identity-settings.mjs';

test('更新设置记录可公开的前后值并保留仍活跃的镜像会话', () => {
  const minute = 60_000;
  const now = 90 * minute;
  const webhookOrigin = 'https://notification.invalid';
  const webhookBefore = `${webhookOrigin}/hook/${randomBytes(16).toString('hex')}`;
  const webhookAfter = `${webhookOrigin}/next?key=${randomBytes(16).toString('hex')}`;
  const store = {
    state: {
      settings: { notifyWebhookUrl: webhookBefore },
      sessions: [
        { id: 'mounted', lastSeenAt: now - 60 * minute, createdAt: now - 70 * minute },
        { id: 'idle', lastSeenAt: now - 20 * minute, createdAt: now - 25 * minute },
        { id: 'actor', lastSeenAt: now - 20 * minute, createdAt: now - 25 * minute },
        { id: 'active', lastSeenAt: now - minute, createdAt: now - 10 * minute },
      ],
      users: [],
    },
    update(change) {
      return change(this.state);
    },
  };
  const revoked = [];
  const audit = [];
  const route = createSettingsRoutes({
    config: { webhookUrl: webhookAfter },
    store,
    now: () => now,
    active: { revokeSession: id => revoked.push(id) },
    identity: {
      sessionIsLive: (session, settings, time) =>
        expiresAt(session, settings) > time &&
        (session.id === 'mounted' || session.lastSeenAt + settings.idleTimeoutMin * minute > time),
    },
  }, ctx => assert.equal(ctx.user.role, 'admin'))['PATCH /api/settings'];
  const body = {
    idleTimeoutMin: 10,
    requireTotp: false,
    notifyWebhookUrl: webhookAfter,
    defaultDesktopQuality: 'gray',
  };
  const ctx = {
    user: { role: 'admin' },
    session: { id: 'actor' },
    body,
    audit: (type, summary, ok, details) => audit.push({ type, summary, ok, details }),
    send(status, data) {
      assert.equal(status, 200);
      assert.equal(data.idleTimeoutMin, 10);
    },
  };
  route(ctx);
  assert.deepEqual(revoked, ['idle']);
  assert.deepEqual(store.state.sessions.map(session => session.id), ['mounted', 'actor', 'active']);
  assert.equal(store.state.sessions.find(session => session.id === 'actor').lastSeenAt, now);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].type, 'settings.update');
  assert.equal(audit[0].ok, true);
  assert.deepEqual(audit[0].details.fields.toSorted(), Object.keys(body).toSorted());
  assert.deepEqual(audit[0].details.changes, {
    idleTimeoutMin: { before: 30, after: 10 },
    requireTotp: { before: true, after: false },
    defaultDesktopQuality: { before: 'color64k', after: 'gray' },
    notifyWebhookUrl: { changed: true },
  });
  assert.equal(JSON.stringify(audit).includes(webhookBefore), false);
  assert.equal(JSON.stringify(audit).includes(webhookAfter), false);
  route(ctx);
  assert.equal(audit.length, 1);
  ctx.body = { maxSessionHours: 0.25 };
  route(ctx);
  assert.deepEqual(revoked, ['idle', 'mounted', 'actor']);
  assert.deepEqual(store.state.sessions.map(session => session.id), ['active']);
});

test('通知只发送到配置批准的完整地址，旧配置只批准根地址', async t => {
  const origin = 'https://notification.invalid';
  const base = {
    dataDir: join(tmpdir(), 'amt-config-test', 'data'),
    keyFile: join(tmpdir(), 'amt-config-test', 'key'),
    allowHttp: true,
  };
  const approved = `${origin}/notifications?kind=amt`;
  const oldConfig = parseConfig({ ...base, webhookOrigin: origin });
  const config = parseConfig({ ...base, webhookOrigin: origin, webhookUrl: approved });
  assert.equal(oldConfig.webhookUrl, origin + '/');
  assert.equal(config.webhookUrl, approved);
  assert.equal(parseConfig({ ...base, webhookOrigin: origin, webhookUrl: '' }).webhookUrl, '');
  assert.throws(() => parseConfig({ ...base, webhookOrigin: approved }), /webhookOrigin/);
  assert.throws(() => parseConfig({ ...base, webhookUrl: `${origin}/notifications#` }), /webhookUrl/);

  const store = {
    state: { settings: { notifyWebhookUrl: approved }, sessions: [], users: [] },
    update(change) { return change(this.state); },
  };
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const ctx = { body: {}, audit() {}, send(status, data) { this.result = { status, data }; } };
  const oldRoutes = createSettingsRoutes({ config: oldConfig, store }, () => {});
  await oldRoutes['POST /api/settings/test-webhook'](ctx);
  assert.equal(ctx.result.data.ok, false);
  assert.equal(fetch.mock.callCount(), 0);

  const routes = createSettingsRoutes({ config, store }, () => {});
  const patch = routes['PATCH /api/settings'];
  for (const notifyWebhookUrl of [
    `${origin}/another?kind=amt`,
    `${origin}/notifications?kind=other`,
    'https://elsewhere.invalid/notifications?kind=amt',
  ]) {
    ctx.body = { notifyWebhookUrl };
    assert.throws(() => patch(ctx), {
      status: 422, code: 'validation', message: '请填写服务器配置允许的完整通知地址，或留空。',
    });
  }
  ctx.body = { notifyWebhookUrl: 'https://NOTIFICATION.invalid:443/notifications?kind=amt' };
  patch(ctx);
  assert.equal(ctx.result.data.notifyWebhookUrl, approved);
  await routes['POST /api/settings/test-webhook'](ctx);
  assert.equal(ctx.result.data.ok, true);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[0], approved);
  assert.equal(fetch.mock.calls[0].arguments[1].redirect, 'error');

  ctx.body = { notifyWebhookUrl: '' };
  patch(ctx);
  assert.equal(ctx.result.data.notifyWebhookUrl, '');
  await routes['POST /api/settings/test-webhook'](ctx);
  assert.equal(ctx.result.data.ok, false);
  assert.equal(fetch.mock.callCount(), 1);
});
