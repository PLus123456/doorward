import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openAudit } from '../audit.mjs';
import { parseConfig } from '../config.mjs';
import { createFirstAdmin } from '../identity.mjs';
import { sha256 } from '../identity-crypto.mjs';
import { createLocalAdmin, recoverLocalUser } from '../identity-recovery.mjs';
import { startServer } from '../service.mjs';
import { initKey, openStore } from '../store.mjs';
import { codeNow } from './totp-helper.mjs';

const admin = fileURLToPath(new URL('../../tools/admin.mjs', import.meta.url));
const execute = promisify(execFile);
const env = { ...process.env };
delete env.CREDENTIALS_DIRECTORY;

async function enterPassword(args, password) {
  // 用系统伪终端转接测试进程的管道，保留真实的 TTY 与回显行为。
  const driver = `
import errno, os, pty, select, subprocess, sys

master, slave = pty.openpty()
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
try:
    while True:
        ready, _, _ = select.select([master, 0], [], [])
        if master in ready:
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
            sys.stdout.flush()
        if 0 in ready:
            chunk = os.read(0, 65536)
            if not chunk:
                child.terminate()
                break
            os.write(master, chunk)
finally:
    os.close(master)
sys.exit(child.wait())
`;
  return runTerminal(['-c', driver, process.execPath, ...args], password);
}

async function runTerminal(args, password) {
  const child = spawn('python3', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let transcript = '';
  let first = false, second = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', text => {
    transcript += text;
    if (!first && transcript.includes('请输入密码：')) {
      first = true;
      child.stdin.write(`${password}\r`);
    }
    if (!second && transcript.includes('再次输入：')) {
      second = true;
      child.stdin.write(`${password}\r`);
    }
  });
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', text => { transcript += text; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 8000);
  try {
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(transcript.includes(password), false, '终端回显了假密码');
    assert.equal(status, 0, transcript);
    assert.ok(first && second, '恢复命令应在终端双录密码');
  } finally {
    clearTimeout(timeout);
    child.stdin.destroy();
  }
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'amt-recovery-'));
  const configFile = join(dir, 'config.json');
  const raw = { host: '127.0.0.1', port: 0, allowHttp: true, dataDir: join(dir, 'data'), keyFile: join(dir, 'key') };
  await writeFile(configFile, JSON.stringify(raw), { mode: 0o600 });
  initKey(parseConfig(raw));
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  return {
    raw, configFile,
    async start() { return app = await startServer(parseConfig(raw)); },
    async stop() { await app.close(); app = null; },
  };
}

function browser(origin) {
  const cookies = new Map();
  const cookie = () => [...cookies.values()].join('; ');
  async function request(method, path, body, { csrf, cookie: session = cookie() } = {}) {
    const headers = { Origin: origin, Cookie: session };
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(origin + path, { method, headers, body: JSON.stringify(body) });
    for (const raw of response.headers.getSetCookie()) {
      const [value] = raw.split(';');
      cookies.set(value.split('=')[0], value);
    }
    return response;
  }
  return { request, cookie };
}

async function applyRecovery(local, operation, username, argument, password) {
  if (process.geteuid() === 0) {
    const args = [admin, operation, local.configFile, username];
    if (argument !== undefined) args.push(argument);
    return password === undefined ? execute(process.execPath, args, { env }) : enterPassword(args, password);
  }

  // 普通开发账户使用它自有的临时存储验证恢复逻辑。真实 root 环境走上面的 CLI。
  const config = parseConfig(local.raw);
  const store = openStore(config);
  let audit;
  try {
    audit = openAudit(config, store);
    if (operation === 'create-admin') {
      await createLocalAdmin({ store, audit }, { username, displayName: argument }, () => password);
    } else {
      await recoverLocalUser({ store, audit }, operation, username, argument, () => password);
    }
  } finally {
    try { audit?.close(); } finally { store.close(); }
  }
}

test('本地恢复拒绝无系统授权的进程，设置密码须使用终端', async t => {
  const { configFile } = await fixture(t);
  if (process.geteuid() !== 0) {
    await assert.rejects(execute(process.execPath, [admin, 'unlock', configFile, 'maintainer'], { env }), error => (
      error.code === 1 && error.stderr.includes('请由 root')
    ));
  }
  await assert.rejects(execute(process.execPath, [admin, 'reset-password', configFile, 'maintainer'], { env }), error => (
    error.code === 1 && error.stderr.includes('请在交互式终端中输入密码')
  ));
});

test('旧式首次管理员命令可在伪终端录入随机密码且不回显', async t => {
  const local = await fixture(t);
  const username = 'firstadmin';
  const password = randomBytes(24).toString('base64url');
  await enterPassword([admin, local.configFile, username], password);
  const state = await readFile(join(local.raw.dataDir, 'state.json'), 'utf8');
  assert.equal(JSON.parse(state).users[0].username, username);
  assert.equal(state.includes(password), false);
});

test('验收 26 · 本地命令解锁、重置两步验证、重置密码及增设管理员', async t => {
  const local = await fixture(t);
  const user = { username: 'maintainer', password: randomBytes(24).toString('base64url') };
  const extraAdmin = { username: 'replacement', password: randomBytes(24).toString('base64url') };
  const newPassword = randomBytes(24).toString('base64url');
  const run = (...args) => applyRecovery(local, ...args);

  let app = await local.start();
  await createFirstAdmin(app.runtime, user);
  const primary = browser(app.origin);
  assert.equal((await primary.request('POST', '/api/auth/login', user)).status, 200);
  const enrollment = await (await primary.request('GET', '/api/session')).json();
  const setup = await (await primary.request('POST', '/api/account/totp/setup', undefined, { csrf: enrollment.csrfToken })).json();
  const activated = await primary.request('POST', '/api/account/totp/enable', { code: codeNow(setup.secret) }, { csrf: enrollment.csrfToken });
  assert.equal(activated.status, 200);
  const { recoveryCodes } = await activated.json();
  const previousCookie = primary.cookie();
  const pending = browser(app.origin);
  assert.equal((await (await pending.request('POST', '/api/auth/login', user)).json()).next, 'totp');

  const address = sha256('127.0.0.1');
  const targetKey = `account:${sha256(user.username)}:${address}`;
  const otherKey = `account:${sha256('bystander')}:${address}`;
  const otherAddressKey = `ip:${sha256('192.0.2.30')}`;
  app.runtime.store.update(state => {
    const lockedUntil = Date.now() + 600_000;
    for (const key of [targetKey, otherKey, `ip:${address}`, otherAddressKey]) {
      state.limits[key] = { count: 5, expiresAt: lockedUntil, lockedUntil };
    }
  });
  assert.equal((await browser(app.origin).request('POST', '/api/auth/login', user)).status, 429);
  await assert.rejects(run('unlock', user.username));
  await local.stop();

  await run('unlock', user.username, '127.0.0.1');
  const snapshot = () => readFile(join(local.raw.dataDir, 'state.json'), 'utf8').then(JSON.parse);
  const unlocked = await snapshot();
  assert.equal(Object.hasOwn(unlocked.limits, targetKey), false);
  assert.equal(Object.hasOwn(unlocked.limits, `ip:${address}`), false);
  assert.ok(unlocked.limits[otherKey] && unlocked.limits[otherAddressKey]);
  await run('reset-totp', user.username);

  app = await local.start();
  const restarted = browser(app.origin);
  assert.equal((await restarted.request('GET', '/api/session', undefined, { cookie: previousCookie })).status, 401);
  assert.equal((await restarted.request('POST', '/api/auth/totp', { recoveryCode: recoveryCodes[0] }, { cookie: pending.cookie() })).status, 401);
  const recovered = await restarted.request('POST', '/api/auth/login', user);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).next, 'done');
  const me = await (await restarted.request('GET', '/api/session')).json();
  assert.equal(me.user.totpEnabled, false);
  assert.equal(me.user.mustEnrollTotp, true);
  const beforeReset = restarted.cookie();
  await local.stop();

  await run('reset-password', user.username, undefined, newPassword);
  await run('create-admin', extraAdmin.username, '另一个管理员', extraAdmin.password);
  app = await local.start();
  const loggedIn = browser(app.origin);
  assert.equal((await loggedIn.request('GET', '/api/session', undefined, { cookie: beforeReset })).status, 401);
  assert.equal((await loggedIn.request('POST', '/api/auth/login', user)).status, 401);
  assert.equal((await loggedIn.request('POST', '/api/auth/login', { ...user, password: newPassword })).status, 200);
  const other = browser(app.origin);
  assert.equal((await other.request('POST', '/api/auth/login', extraAdmin)).status, 200);
  assert.equal((await (await other.request('GET', '/api/session')).json()).user.role, 'admin');

  const audit = app.runtime.audit.query(new URLSearchParams('pageSize=100'), null);
  const actions = audit.items.filter(record => record.user === null && record.details.actor === 'root' && record.details.via === 'local');
  const expectedActions = ['unlock', 'reset-totp', 'reset-password', 'create-admin'];
  assert.deepEqual(new Set(actions.map(record => record.details.action)), new Set(expectedActions));
  for (const action of expectedActions) {
    const pair = actions.filter(record => record.details.action === action);
    assert.deepEqual(pair.map(record => record.details.phase), ['result', 'requested']);
    assert.equal(pair[0].details.outcome, 'succeeded');
    assert.equal(pair[0].details.operationId, pair[1].details.operationId);
  }
  const scoped = app.runtime.audit.query(new URLSearchParams(), { id: 'app-account', username: 'root' });
  assert.equal(scoped.items.some(record => record.details.via === 'local'), false);
  const state = await readFile(join(local.raw.dataDir, 'state.json'), 'utf8');
  for (const secret of [user.password, extraAdmin.password, newPassword, setup.secret, ...recoveryCodes]) {
    assert.equal(state.includes(secret), false);
    assert.equal(JSON.stringify(actions).includes(secret), false);
  }
});
