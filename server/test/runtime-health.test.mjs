import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '../config.mjs';
import { logOperationalEvent } from '../ops-log.mjs';
import { startServer } from '../service.mjs';
import { initKey, openStore } from '../store.mjs';

const main = fileURLToPath(new URL('../main.mjs', import.meta.url));

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'amt-runtime-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return {
    dataDir: join(temp, 'data'), keyFile: join(temp, 'secrets', 'master.key'),
    configFile: join(temp, 'config.json'), host: '127.0.0.1', port: 0, allowHttp: true,
  };
}

function addLock(config, pid, identity) {
  const lock = join(config.dataDir, '.writer.lock');
  mkdirSync(lock, { mode: 0o700 });
  const file = join(lock, `owner.${pid}.${randomUUID()}`);
  writeFileSync(file, identity === null ? '' : JSON.stringify(identity), { mode: 0o600 });
  return file;
}

function currentLock(config) {
  const lock = join(config.dataDir, '.writer.lock');
  const [marker] = readdirSync(lock);
  const content = readFileSync(join(lock, marker), 'utf8');
  return content ? JSON.parse(content) : null;
}

test('写锁识别同一个活的持锁进程并保留数据', t => {
  const config = fixture(t);
  initKey(config);
  const store = openStore(config);
  t.after(() => store.close());
  store.update(state => { state.settings.marker = true; });
  if (process.platform === 'linux') {
    const identity = currentLock(config);
    assert.equal(identity.bootId, readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim());
    assert.match(identity.startTicks, /^\d+$/);
  }
  assert.throws(() => openStore(config), /已有进程在写入/);
  assert.equal(store.state.settings.marker, true);
});

test('上一轮启动的写锁可回收，即使同一个 PID 当前存活', t => {
  const config = fixture(t);
  initKey(config);
  const store = openStore(config);
  const identity = currentLock(config);
  store.close();
  if (!identity?.bootId) {
    t.skip('当前环境读不到启动标识');
    return;
  }
  addLock(config, process.pid, { ...identity, bootId: randomUUID() });
  const reopened = openStore(config);
  t.after(() => reopened.close());
  assert.equal(currentLock(config).bootId, identity.bootId);
});

test('Linux 写锁可回收同一次启动中被不同进程占用的 PID', { skip: process.platform !== 'linux' }, t => {
  const config = fixture(t);
  initKey(config);
  const store = openStore(config);
  const identity = currentLock(config);
  store.close();
  addLock(config, process.pid, { ...identity, startTicks: String(BigInt(identity.startTicks) + 1n) });
  const reopened = openStore(config);
  t.after(() => reopened.close());
  assert.deepEqual(currentLock(config), identity);
});

test('旧版写锁兼容空标记，已退出的 PID 可回收，同身份的活 PID 保留', t => {
  const config = fixture(t);
  initKey(config);
  const oldLock = addLock(config, process.pid, null);
  utimesSync(oldLock, new Date(0), new Date(0));
  assert.throws(() => openStore(config), { reason: 'lock_legacy_busy' });
  assert.equal(existsSync(oldLock), true);
  rmSync(join(config.dataDir, '.writer.lock'), { recursive: true });

  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  addLock(config, exited.pid, null);
  const store = openStore(config);
  t.after(() => store.close());
  assert.equal(store.state.users.length, 0);
});

test('Linux 旧版写锁遇到可确认属主不同的活 PID 时回收', {
  skip: process.platform !== 'linux' || process.getuid() !== 0,
}, t => {
  const config = fixture(t);
  initKey(config);
  const marker = addLock(config, process.pid, null);
  chownSync(marker, 65534, 65534);
  const store = openStore(config);
  t.after(() => store.close());
  assert.equal(existsSync(marker), false);
});

test('损坏或未知格式的锁保留给管理员检查', t => {
  const config = fixture(t);
  initKey(config);
  const marker = addLock(config, process.pid, { wrong: true });
  assert.throws(() => openStore(config), { reason: 'lock_invalid' });
  assert.equal(existsSync(marker), true);
});

test('匿名审计分段保护既有数据，写入中断的临时检查点可清理', t => {
  const config = fixture(t);
  initKey(config);
  const segment = join(config.dataDir, 'audit-anon.0000000000000001.jsonl');
  writeFileSync(segment, '', { mode: 0o600 });
  assert.throws(() => openStore(config), { reason: 'data_missing' });
  assert.equal(existsSync(join(config.dataDir, 'state.json')), false);
  rmSync(segment);

  const store = openStore(config);
  store.close();
  const temporary = join(config.dataDir, `.audit-anon-checkpoint.json.${randomUUID()}.tmp`);
  writeFileSync(temporary, '', { mode: 0o600 });
  const reopened = openStore(config);
  t.after(() => reopened.close());
  assert.equal(existsSync(temporary), false);
});

function cliFailure(config) {
  const result = spawnSync(process.execPath, [main, config.configFile], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 1);
  const event = JSON.parse(result.stderr.trim());
  assert.equal(event.event, 'service.start_failed');
  return { event, stderr: result.stderr };
}

test('正常启动入口报告足以定位的失败原因并丢弃不可信错误内容', { timeout: 30_000 }, t => {
  const config = fixture(t);
  const secret = randomBytes(24).toString('hex');
  assert.equal(cliFailure(config).event.reason, 'config_missing');
  writeFileSync(config.configFile, `{"host": "${secret}`);
  const malformed = cliFailure(config);
  assert.equal(malformed.event.reason, 'config_json');
  assert.equal(malformed.stderr.includes(secret), false);

  writeFileSync(config.configFile, JSON.stringify(config));
  assert.equal(cliFailure(config).event.reason, 'key_missing');
  initKey(config);
  chmodSync(config.keyFile, 0o644);
  assert.equal(cliFailure(config).event.reason, 'key_permissions');
  chmodSync(config.keyFile, 0o600);
  const marker = addLock(config, process.pid, null);
  assert.equal(cliFailure(config).event.reason, 'lock_legacy_busy');
  assert.equal(existsSync(marker), true);
});

test('子进程从正常入口启动和停止时都留记录', { timeout: 15_000 }, async t => {
  const config = fixture(t);
  initKey(config);
  writeFileSync(config.configFile, JSON.stringify(config));
  const node = spawn(process.execPath, [main, config.configFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(node, 'close');
  const lines = createInterface({ input: node.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    if (node.exitCode === null) node.kill('SIGKILL');
    await exited;
    await lines.return();
  });
  const first = await lines.next();
  assert.equal(first.done, false);
  const start = JSON.parse(first.value);
  assert.equal(start.event, 'service.start');
  const response = await fetch(`http://127.0.0.1:${start.port}/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });

  const occupied = fixture(t);
  occupied.port = start.port;
  initKey(occupied);
  writeFileSync(occupied.configFile, JSON.stringify(occupied));
  assert.equal(cliFailure(occupied).event.reason, 'listen_busy');

  node.kill('SIGTERM');
  const stop = await lines.next();
  assert.equal(stop.done, false);
  assert.equal(JSON.parse(stop.value).event, 'service.stop');
  assert.deepEqual(await exited, [0, null]);
});

test('审计实际写入失败后记录一次故障，健康检查随之失败', { timeout: 15_000 }, async t => {
  const messages = [];
  t.mock.method(console, 'error', text => messages.push(JSON.parse(text)));
  const config = fixture(t);
  initKey(config);
  const app = await startServer(parseConfig(config));
  t.after(() => app.close());
  const request = { type: 'login.ok', user: 'sim', ip: '127.0.0.1', summary: '测试操作记录' };
  app.runtime.audit.record(request);
  const segment = readdirSync(config.dataDir).find(name => /^audit\.\d+\.jsonl$/.test(name));
  assert.ok(segment);
  const target = join(config.dataDir, segment);
  renameSync(target, `${target}.test-copy`);
  mkdirSync(target);
  assert.throws(() => app.runtime.audit.record(request));
  assert.throws(() => app.runtime.audit.record(request));
  const response = await fetch(`${app.origin}/healthz`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false });
  assert.equal(messages.filter(row => row.event === 'audit.write_failed').length, 1);
});

test('运行日志只接受固定事件和允许的字段', t => {
  const output = [];
  t.mock.method(console, 'error', line => output.push(line));
  const secret = randomBytes(30).toString('hex');
  const error = Object.assign(new Error(secret), { code: 'EIO', path: secret });
  const deviceId = randomUUID();
  logOperationalEvent('amt.auth_failed', { deviceId, error, user: secret, password: secret });
  logOperationalEvent('audit.write_failed', { error: Object.assign(new Error(secret), { code: secret }) });
  logOperationalEvent(secret, { deviceId });
  assert.equal(output.length, 2);
  assert.ok(output.every(row => !row.includes(secret)));
  const [auth, audit] = output.map(line => JSON.parse(line));
  assert.equal(auth.event, 'amt.auth_failed');
  assert.equal(auth.deviceId, deviceId);
  assert.equal(auth.code, 'EIO');
  assert.equal(audit.event, 'audit.write_failed');
  assert.equal(Object.hasOwn(audit, 'code'), false);
});
