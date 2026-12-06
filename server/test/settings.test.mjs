import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { backupData, restoreData } from '../../tools/ops/archive.mjs';
import { openAudit } from '../audit.mjs';
import { parseConfig, webhookMarkerUrl } from '../config.mjs';
import { createSettingsRoutes, expiresAt } from '../identity-settings.mjs';
import { startServer } from '../service.mjs';
import { initKey, openStore } from '../store.mjs';

test('更新设置记录可公开的前后值并保留仍活跃的镜像会话', () => {
  const minute = 60_000;
  const now = 90 * minute;
  const webhookOrigin = 'https://notification.invalid';
  const webhookAfter = `${webhookOrigin}/next?key=${randomBytes(16).toString('hex')}`;
  const webhookId = 'A'.repeat(43);
  const store = {
    state: {
      settings: {},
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
    webhookDestinationId: () => webhookId,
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
  assert.equal(store.state.settings.notifyWebhookId, webhookId);
  assert.equal(Object.hasOwn(store.state.settings, 'notifyWebhookUrl'), false);
  assert.deepEqual(store.state.sessions.map(session => session.id), ['mounted', 'actor', 'active']);
  assert.equal(store.state.sessions.find(session => session.id === 'actor').lastSeenAt, now);
  assert.equal(audit.length, 2);
  const [intent, result] = audit;
  assert.equal(intent.type, 'settings.update');
  assert.equal(intent.details.phase, 'requested');
  assert.equal(result.type, 'settings.update');
  assert.equal(result.ok, true);
  assert.equal(result.details.phase, 'result');
  assert.equal(result.details.outcome, 'succeeded');
  assert.equal(result.details.operationId, intent.details.operationId);
  assert.deepEqual(result.details.fields.toSorted(), Object.keys(body).toSorted());
  assert.deepEqual(result.details.changes, {
    idleTimeoutMin: { before: 30, after: 10 },
    requireTotp: { before: true, after: false },
    defaultDesktopQuality: { before: 'color64k', after: 'gray' },
    notifyWebhookUrl: { changed: true },
  });
  assert.equal(JSON.stringify(audit).includes(webhookAfter), false);
  assert.equal(JSON.stringify(audit).includes(webhookId), false);
  route(ctx);
  assert.equal(audit.length, 2);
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
  const token = randomBytes(16).toString('hex');
  const approved = `${origin}/notifications?key=${token}`;
  const webhookId = 'A'.repeat(43);
  const oldConfig = parseConfig({ ...base, webhookOrigin: origin });
  const config = parseConfig({ ...base, webhookOrigin: origin, webhookUrl: approved });
  assert.equal(oldConfig.webhookUrl, origin + '/');
  assert.equal(config.webhookUrl, approved);
  assert.equal(parseConfig({ ...base, webhookOrigin: origin, webhookUrl: '' }).webhookUrl, '');
  assert.throws(() => parseConfig({ ...base, webhookOrigin: approved }), /webhookOrigin/);
  assert.throws(() => parseConfig({ ...base, webhookUrl: `${origin}/notifications#` }), /webhookUrl/);
  assert.throws(() => parseConfig({ ...base, webhookUrl: webhookMarkerUrl }), /webhookUrl/);

  const store = {
    state: { settings: {}, sessions: [], users: [] },
    update(change) { return change(this.state); },
    webhookDestinationId: target => target === approved ? webhookId : 'B'.repeat(43),
  };
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const ctx = { body: {}, audit() {}, send(status, data) { this.result = { status, data }; } };
  const routes = createSettingsRoutes({ config, store }, () => {});
  const patch = routes['PATCH /api/settings'];
  for (const notifyWebhookUrl of [
    `${origin}/another?key=${token}`,
    `${origin}/notifications?key=other`,
    'https://elsewhere.invalid/notifications',
    webhookMarkerUrl + 'B'.repeat(43),
  ]) {
    ctx.body = { notifyWebhookUrl };
    assert.throws(() => patch(ctx), { status: 422, code: 'validation' });
  }
  ctx.body = { notifyWebhookId: webhookId };
  assert.throws(() => patch(ctx), { status: 422, code: 'validation' });

  // 旧客户端仍可提交同一完整 URL，但得到的只有可回存的标记。
  ctx.body = { notifyWebhookUrl: `https://NOTIFICATION.invalid:443/notifications?key=${token}` };
  patch(ctx);
  const marker = webhookMarkerUrl + webhookId;
  assert.equal(ctx.result.data.notifyWebhookUrl, marker);
  assert.equal(JSON.stringify(ctx.result.data).includes(token), false);
  assert.deepEqual(store.state.settings, { notifyWebhookId: webhookId });
  routes['GET /api/settings'](ctx);
  assert.equal(ctx.result.data.notifyWebhookUrl, marker);
  ctx.body = { notifyWebhookUrl: marker };
  patch(ctx);
  assert.equal(ctx.result.data.notifyWebhookUrl, marker);

  const oldRoutes = createSettingsRoutes({ config: oldConfig, store }, () => {});
  await oldRoutes['POST /api/settings/test-webhook'](ctx);
  assert.equal(ctx.result.data.ok, false);
  assert.equal(fetch.mock.callCount(), 0);

  await routes['POST /api/settings/test-webhook'](ctx);
  assert.equal(ctx.result.data.ok, true);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[0] === approved, true);
  assert.equal(fetch.mock.calls[0].arguments[1].redirect, 'error');

  ctx.body = { notifyWebhookUrl: '' };
  patch(ctx);
  assert.equal(ctx.result.data.notifyWebhookUrl, '');
  await routes['POST /api/settings/test-webhook'](ctx);
  assert.equal(ctx.result.data.ok, false);
  assert.equal(fetch.mock.callCount(), 1);

  ctx.body = { notifyWebhookUrl: 'configured' };
  patch(ctx);
  assert.equal(ctx.result.data.notifyWebhookUrl, marker);
  fetch.mock.mockImplementationOnce(() => { throw new Error(approved); });
  await routes['POST /api/settings/test-webhook'](ctx);
  assert.equal(ctx.result.data.ok, false);
  assert.equal(JSON.stringify(ctx.result.data).includes(token), false);
});

test('旧版归档在发布前迁移通知地址，换配置后保持关闭', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'amt-webhook-migration-'));
  const token = randomBytes(16).toString('hex');
  const legacyUrl = `https://notification.invalid/${token}`;
  const dataDir = join(dir, 'original');
  const legacyBackup = join(dir, 'legacy.amtbak');
  const currentBackup = join(dir, 'current.amtbak');
  const restored = join(dir, 'restored');
  const mismatched = join(dir, 'restored-with-new-url');
  const currentRestored = join(dir, 'restored-current');
  const keyFile = join(dir, 'key');
  const configFor = (dataDir, webhookUrl) => parseConfig({
    dataDir, keyFile, webhookUrl, allowHttp: true, host: '127.0.0.1', port: 0,
  });
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const original = configFor(dataDir, legacyUrl);
  initKey(original);
  const store = openStore(original);
  const expectedBinding = store.webhookDestinationId(legacyUrl);
  try {
    const audit = openAudit(original, store);
    try { store.update(state => { state.settings.notifyWebhookUrl = `https://NOTIFICATION.invalid:443/${token}`; }); }
    finally { audit.close(); }
  } finally {
    store.close();
  }
  const legacyStatePath = join(dataDir, 'state.json');
  const legacyState = readFileSync(legacyStatePath);
  // 生成旧版 v1 归档，绕开本次新版备份的内存迁移。
  const magic = Buffer.from('amt-console backup v1\n');
  const master = readFileSync(keyFile);
  const archiveKey = hkdfSync('sha256', master, Buffer.alloc(0), 'amt-console/backup/v1', 32);
  master.fill(0);
  const nonce = randomBytes(12);
  const archivedFiles = [
    ['audit-checkpoint.json', readFileSync(join(dataDir, 'audit-checkpoint.json'))],
    ['state.json', legacyState],
  ];
  const manifest = archivedFiles.map(([name, bytes]) => ({ name, size: bytes.length }));
  const payload = gzipSync(Buffer.concat([Buffer.from(`${JSON.stringify(manifest)}\n`), ...archivedFiles.map(([, bytes]) => bytes)]));
  const cipher = createCipheriv('aes-256-gcm', archiveKey, nonce);
  cipher.setAAD(magic);
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  const originalArchive = Buffer.concat([magic, nonce, ciphertext, cipher.getAuthTag()]);
  writeFileSync(legacyBackup, originalArchive, { mode: 0o600 });

  await backupData(dataDir, currentBackup, keyFile);
  const currentArchive = readFileSync(currentBackup);
  const decipher = createDecipheriv('aes-256-gcm', archiveKey, currentArchive.subarray(magic.length, magic.length + 12));
  new Uint8Array(archiveKey).fill(0);
  decipher.setAAD(magic);
  decipher.setAuthTag(currentArchive.subarray(-16));
  const currentPayload = gunzipSync(Buffer.concat([
    decipher.update(currentArchive.subarray(magic.length + 12, -16)), decipher.final(),
  ]));
  assert.equal(currentPayload.includes(token), false);
  assert.equal(currentPayload.includes(expectedBinding), true);
  assert.equal(readFileSync(legacyStatePath).equals(legacyState), true);

  await restoreData(legacyBackup, restored, keyFile);
  await restoreData(legacyBackup, mismatched, keyFile);
  await restoreData(currentBackup, currentRestored, keyFile);
  assert.equal(readFileSync(legacyBackup).equals(originalArchive), true);
  for (const directory of [restored, mismatched, currentRestored]) {
    const disk = readFileSync(join(directory, 'state.json'), 'utf8');
    assert.equal(disk.includes(token), false);
    const { settings } = JSON.parse(disk);
    assert.equal(Object.hasOwn(settings, 'notifyWebhookUrl'), false);
    assert.equal(settings.notifyWebhookId, expectedBinding);
  }

  async function boot(directory, url) {
    await app?.close();
    app = await startServer(configFor(directory, url));
    const disk = readFileSync(join(directory, 'state.json'), 'utf8');
    assert.equal(disk.includes(token), false);
    const { settings } = JSON.parse(disk);
    assert.equal(Object.hasOwn(settings, 'notifyWebhookUrl'), false);
    return settings.notifyWebhookId;
  }

  const binding = await boot(dataDir, legacyUrl);
  assert.equal(binding, expectedBinding);
  assert.equal(await boot(dataDir, legacyUrl), binding);
  assert.equal(await boot(dataDir, 'https://notification.invalid/replacement'), undefined);
  assert.equal(await boot(dataDir, legacyUrl), undefined);
  assert.equal(await boot(restored, legacyUrl), binding);
  assert.equal(await boot(restored, ''), undefined);
  assert.equal(await boot(restored, legacyUrl), undefined);
  assert.equal(await boot(mismatched, 'https://notification.invalid/replacement'), undefined);
  assert.equal(await boot(currentRestored, legacyUrl), binding);
});
