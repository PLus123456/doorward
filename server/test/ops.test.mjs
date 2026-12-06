import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startServer } from '../main.mjs';
import { parseConfig } from '../config.mjs';
import { initKey } from '../store.mjs';
import { createFirstAdmin } from '../identity.mjs';
import { codeNow } from './totp-helper.mjs';
import { startFakeAmt } from '../../tools/fake-amt.mjs';
import { waitForHealth } from '../../tools/ops/health.mjs';

const execute = promisify(execFile);
const project = fileURLToPath(new URL('../..', import.meta.url));

function consoleClient(origin) {
  const cookies = new Map();
  const cookie = () => [...cookies.values()].join('; ');
  async function call(method, route, { csrf, body, sessionCookie = cookie() } = {}) {
    const headers = { Origin: origin, Cookie: sessionCookie };
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(origin + route, { method, headers, body: JSON.stringify(body) });
    for (const cookieHeader of res.headers.getSetCookie()) {
      const [pair] = cookieHeader.split(';');
      cookies.set(pair.split('=')[0], pair);
    }
    return res;
  }
  return { call, cookie };
}

async function command(tool, ...args) {
  return execute(process.execPath, [join(project, 'tools/ops', `${tool}.mjs`), ...args]);
}

test('部署链接下的健康检查使用配置的站点与可信代理标头', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'amt-health-'));
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  const config = parseConfig({
    dataDir: join(dir, 'data'), keyFile: join(dir, 'key'), host: '127.0.0.1', port: 0,
    trustProxy: true, origin: 'https://amt.example.test',
  });
  initKey(config);
  app = await startServer(config);
  assert.equal(await waitForHealth(config, 1000), true);
  assert.equal(await waitForHealth({ ...config, origin: 'https://other.example.test' }, 100), false);

  const link = join(dir, 'current');
  const configPath = join(dir, 'config.json');
  await symlink(project, link, 'dir');
  await writeFile(configPath, JSON.stringify(config));
  const path = join(link, 'tools/ops/health.mjs');
  const env = { ...process.env, AMT_CONSOLE_CONFIG: configPath };
  await execute(process.execPath, [path], { env });
  await writeFile(configPath, '{}');
  await assert.rejects(execute(process.execPath, [path], { env }), { code: 1 });
});

test('直连 HTTPS 的启动检查核对本机配置的叶证书', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'amt-health-tls-'));
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  async function certificate(name) {
    const keyFile = join(dir, `${name}.key`);
    const certFile = join(dir, `${name}.pem`);
    await execute('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-keyout', keyFile, '-out', certFile,
    ]);
    return { keyFile, certFile };
  }
  let tls, other;
  try {
    [tls, other] = await Promise.all([certificate('bound'), certificate('other')]);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('需要 openssl 生成临时 TLS 证书');
    throw error;
  }
  const config = parseConfig({
    dataDir: join(dir, 'data'), keyFile: join(dir, 'key'), host: '127.0.0.1', port: 0,
    tls, origin: 'https://localhost',
  });
  initKey(config);
  app = await startServer(config);
  assert.equal(await waitForHealth(config, 1000), true);
  assert.equal(await waitForHealth({ ...config, tls: other }, 100), false);
});

test('验收 16 · 备份和恢复后重新验证账号、确认设备并用原凭据连接假 AMT', async t => {
  const dir = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'amt-ops-'));
  const dataDir = join(dir, 'data');
  const restoreDir = join(dir, 'restored');
  const keyFile = join(dir, 'master.key');
  const archive = join(dir, 'recovery.amtbak');
  const amt = { username: 'fakeamt', password: randomBytes(32).toString('base64url') };
  const account = { username: 'backupcheck', displayName: '恢复演练', password: randomBytes(24).toString('base64url') };
  const localFake = { host: '192.0.2.10', wsmanSocket: join(dir, 'ws.sock'), redirectionSocket: join(dir, 'redir.sock') };
  const runtimeConfig = {
    host: '127.0.0.1', port: 0, allowHttp: true, mode: 'demo', keyFile, localFake,
    allowedTargets: [{ address: localFake.host, ports: [16992, 16994] }],
  };
  let app, fake;
  t.after(async () => {
    try { await app?.close(); }
    finally {
      try { await fake?.close(); } finally { await rm(dir, { recursive: true, force: true }); }
    }
  });
  const source = parseConfig({ ...runtimeConfig, dataDir });
  initKey(source);
  fake = await startFakeAmt({ socketPath: localFake.wsmanSocket, ...amt });
  app = await startServer(source);
  await createFirstAdmin(app.runtime, account);
  const before = consoleClient(app.origin);
  const login = { username: account.username, password: account.password };
  assert.equal((await before.call('POST', '/api/auth/login', { body: login })).status, 200);
  const enrollment = await (await before.call('GET', '/api/session')).json();
  const setup = await (await before.call('POST', '/api/account/totp/setup', { csrf: enrollment.csrfToken })).json();
  const enabled = await before.call('POST', '/api/account/totp/enable', {
    csrf: enrollment.csrfToken, body: { code: codeNow(setup.secret) },
  });
  assert.equal(enabled.status, 200);
  const { recoveryCodes } = await enabled.json();
  const session = await (await before.call('GET', '/api/session')).json();
  const added = await before.call('POST', '/api/devices', {
    csrf: session.csrfToken, body: { name: '恢复测试设备', host: localFake.host, amtUser: amt.username, amtPassword: amt.password },
  });
  assert.equal(added.status, 201);
  const device = await added.json();
  const oldCookie = before.cookie();
  const connection = { csrf: session.csrfToken };
  assert.equal((await (await before.call('POST', `/api/devices/${device.id}/test`, connection)).json()).ok, true);
  const earlier = Date.now() - 60_000;
  const clock = t.mock.method(Date, 'now', () => earlier);
  try {
    app.runtime.audit.anonymous({ type: 'denied', ip: '192.0.2.20', summary: '演练时的匿名拒绝。',
      details: { route: 'GET /api/devices/:id', error: 'unauthenticated' } });
  } finally {
    clock.mock.restore();
  }
  const anonymous = await fetch(`${app.origin}/api/devices`);
  assert.equal(anonymous.status, 401);
  await anonymous.json();
  await assert.rejects(command('backup', dataDir, archive, keyFile), { code: 1 });

  await app.close();
  app = null;
  // 模拟他人误放进数据目录的额外文件，快照只携带程序约定的持久数据。
  await writeFile(join(dataDir, 'unrelated'), randomBytes(32), { mode: 0o600 });
  await command('backup', dataDir, archive, keyFile);
  assert.equal((await lstat(archive)).mode & 0o777, 0o600);
  const bytes = await readFile(archive);
  const key = await readFile(keyFile);
  assert.equal(bytes.includes(key), false);
  assert.equal(bytes.includes(Buffer.from(amt.password)), false);
  await assert.rejects(command('backup', dataDir, archive, keyFile), { code: 1 });
  assert.ok(bytes.equals(await readFile(archive)));

  const otherKey = join(dir, 'other.key');
  await writeFile(otherKey, randomBytes(32), { mode: 0o600 });
  await assert.rejects(command('restore', archive, restoreDir, otherKey), { code: 1 });
  await assert.rejects(lstat(restoreDir), { code: 'ENOENT' });
  const damaged = join(dir, 'damaged.amtbak');
  bytes[bytes.length - 1] ^= 1;
  await writeFile(damaged, bytes, { mode: 0o600 });
  await assert.rejects(command('restore', damaged, restoreDir, keyFile), { code: 1 });
  await assert.rejects(lstat(restoreDir), { code: 'ENOENT' });

  await command('restore', archive, restoreDir, keyFile);
  assert.equal((await lstat(restoreDir)).mode & 0o777, 0o700);
  const restored = await readdir(restoreDir);
  assert.ok(restored.includes('state.json') && restored.includes('audit-checkpoint.json'));
  assert.ok(restored.includes('audit-anon-checkpoint.json'));
  assert.ok(restored.some(name => /^audit-anon\.\d{16}\.jsonl$/.test(name)));
  assert.ok(restored.every(name => name === 'state.json' || /^audit(?:-anon)?(?:-checkpoint\.json|\.\d{16}\.jsonl)$/.test(name)));
  await assert.rejects(command('restore', archive, restoreDir, keyFile), { code: 1 });
  app = await startServer(parseConfig({ ...runtimeConfig, dataDir: restoreDir }));
  const after = consoleClient(app.origin);
  assert.equal((await after.call('GET', '/api/session', { sessionCookie: oldCookie })).status, 401);
  const challenge = await after.call('POST', '/api/auth/login', { body: login });
  assert.equal(challenge.status, 200);
  assert.equal((await challenge.json()).next, 'totp');
  assert.equal((await after.call('POST', '/api/auth/totp', { body: { recoveryCode: recoveryCodes[0] } })).status, 200);
  const principal = await (await after.call('GET', '/api/session')).json();
  assert.equal(principal.user.username, account.username);
  const inventory = await (await after.call('GET', '/api/devices')).json();
  assert.ok(inventory.some(value => value.id === device.id && value.hasPassword));
  const result = await after.call('POST', `/api/devices/${device.id}/test`, { csrf: principal.csrfToken });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).ok, true);
  const records = await (await after.call('GET', '/api/audit')).json();
  assert.ok(records.items.some(record => record.type === 'device.create' && record.deviceId === device.id));
  assert.ok(records.items.some(record => record.type === 'denied' && record.details.route === 'GET /api/devices'));
  assert.ok(records.items.some(record => record.type === 'denied' && record.details.route === 'GET /api/devices/:id'));
});
