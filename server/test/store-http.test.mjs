import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from '../application.mjs';
import { parseConfig } from '../config.mjs';
import { createFirstAdmin } from '../identity.mjs';
import { initKey } from '../store.mjs';

function syntheticPassword() {
  return randomBytes(24).toString('base64url');
}

function client(origin) {
  const cookies = new Map();
  let csrf;
  return async (method, path, body) => {
    const headers = { origin, cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; ') };
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(origin + path, { method, headers, body: JSON.stringify(body) });
    for (const entry of response.headers.getSetCookie()) {
      const [pair] = entry.split(';');
      const separator = pair.indexOf('=');
      cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    const text = await response.text();
    const contentType = response.headers.get('content-type');
    const data = contentType?.startsWith('application/json') ? JSON.parse(text) : text;
    if (response.ok && path === '/api/session') csrf = data.csrfToken;
    return { status: response.status, data, contentType, disposition: response.headers.get('content-disposition') };
  };
}

test('真实 HTTP 审计按角色隔离，管理员 CSV 转义公式，已知 I/O 故障阻止变更', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'amt-audit-http-'));
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const config = parseConfig({
    dataDir: join(directory, 'data'), keyFile: join(directory, 'master.key'), allowHttp: true, port: 0,
  });
  initKey(config);
  app = await launch(config);
  const { store, audit } = app.runtime;
  store.update((state) => { state.settings.requireTotp = false; });
  const account = { username: 'admin_account', displayName: '测试管理员', password: syntheticPassword() };
  await createFirstAdmin(app.runtime, account);
  const admin = client(app.origin);
  const viewer = client(app.origin);
  assert.equal((await admin('POST', '/api/auth/login', account)).status, 200);
  assert.equal((await admin('GET', '/api/session')).status, 200);
  const username = 'audit_viewer';
  const creation = await admin('POST', '/api/users', { username, displayName: '审计读者', role: 'viewer' });
  assert.equal(creation.status, 201);
  const temporary = creation.data.tempPassword;
  assert.equal((await viewer('POST', '/api/auth/login', { username, password: temporary })).status, 200);
  assert.equal((await viewer('GET', '/api/session')).status, 200);
  assert.equal((await viewer('POST', '/api/account/password', { current: temporary, next: syntheticPassword() })).status, 204);
  assert.equal((await viewer('GET', '/api/session')).status, 200);

  const all = await admin('GET', '/api/audit');
  assert.equal(all.status, 200);
  assert.ok(all.data.items.some((row) => row.user === account.username));
  assert.ok(all.data.items.some((row) => row.user === username));
  const own = await viewer('GET', '/api/audit');
  assert.equal(own.status, 200);
  assert.ok(own.data.items.length > 0);
  assert.ok(own.data.items.every((row) => row.user === username));
  assert.equal((await viewer('GET', `/api/audit?user=${account.username}`)).data.total, 0);
  assert.equal((await viewer('GET', '/api/audit/export.csv')).status, 403);
  assert.equal((await client(app.origin)('GET', '/api/audit/export.csv')).status, 401);

  const deviceName = '=2*3,"审计设备"';
  audit.record({ type: 'device.create', user: account.username, ip: '127.0.0.1',
    deviceId: 'sample-device', deviceName, summary: '添加测试设备' });
  const exported = await admin('GET', '/api/audit/export.csv?deviceId=sample-device');
  assert.equal(exported.status, 200);
  assert.match(exported.contentType, /^text\/csv\b/);
  assert.equal(exported.disposition, 'attachment; filename="audit.csv"');
  assert.match(exported.data, /"'=2\*3,""审计设备"""/);
  assert.ok(!exported.data.includes(temporary));

  const file = readdirSync(config.dataDir).find((name) => /^audit\.[0-9]{16}\.jsonl$/.test(name));
  const auditPath = join(config.dataDir, file);
  chmodSync(auditPath, 0o400);
  assert.equal((await admin('GET', '/api/audit')).status, 503);
  chmodSync(auditPath, 0o600);
  const blockedUser = 'blocked_account';
  const blocked = await admin('POST', '/api/users', { username: blockedUser, displayName: '断言账户', role: 'viewer' });
  assert.equal(blocked.status, 503);
  assert.ok(store.state.users.every((user) => user.username !== blockedUser));
});
