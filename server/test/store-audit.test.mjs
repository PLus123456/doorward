import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync, chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import { openAudit, verifyAudit } from '../audit.mjs';
import { initKey, openStore, withStoreLock } from '../store.mjs';
import { backupData, restoreData } from '../../tools/ops/archive.mjs';

const day = 24 * 60 * 60 * 1000;
const filePattern = /^audit\.[0-9]{16}\.jsonl$/;

function fixture(t, config = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'amt-store-test-'));
  t?.after(() => rmSync(directory, { recursive: true, force: true }));
  return { dataDir: join(directory, 'data'), keyFile: join(directory, 'secrets', 'master.key'), ...config };
}

function auditFiles(config) {
  return readdirSync(config.dataDir).filter((name) => filePattern.test(name)).sort().map((name) => join(config.dataDir, name));
}

function logBytes(config) {
  return auditFiles(config).reduce((bytes, file) => bytes + lstatSync(file).size, 0);
}

async function readCsv(stream) {
  let output = '';
  for await (const chunk of stream.setEncoding('utf8')) output += chunk;
  return output;
}

function startFixture(t, configOptions) {
  const config = fixture(null, configOptions);
  let store, audit;
  t.after(() => {
    try { audit?.close(); } finally {
      try { store?.close(); } finally { rmSync(join(config.dataDir, '..'), { recursive: true, force: true }); }
    }
  });
  initKey(config);
  store = openStore(config);
  audit = openAudit(config, store);
  return { config, store, audit };
}

function record(audit, fields = {}) {
  return audit.record({ type: 'login.ok', user: 'alex', ip: '192.0.2.1', summary: '登录成功', ...fields });
}

test('密钥只能显式建立，已有数据丢钥或用错钥时拒绝打开', (t) => {
  const config = fixture(t);
  assert.throws(() => openStore(config), /主密钥文件缺失/);
  assert.ok(!existsSync(config.keyFile));
  const inside = join(config.dataDir, 'wrong.key');
  assert.throws(() => initKey({ ...config, keyFile: inside }), /数据目录之外/);
  const alias = join(config.dataDir, '..', 'alias');
  symlinkSync(config.dataDir, alias);
  assert.throws(() => initKey({ ...config, keyFile: join(alias, 'wrong.key') }), /数据目录之外/);

  assert.equal(initKey(config), true);
  assert.equal(initKey(config), false);
  assert.equal(lstatSync(config.keyFile).mode & 0o777, 0o600);
  assert.equal(lstatSync(config.keyFile).size, 32);
  chmodSync(config.keyFile, 0o644);
  assert.throws(() => openStore(config), /权限/);
  chmodSync(config.keyFile, 0o400);
  const store = openStore(config);
  assert.equal(lstatSync(config.dataDir).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(config.dataDir, 'state.json')).mode & 0o777, 0o600);
  store.close();

  unlinkSync(config.keyFile);
  assert.throws(() => initKey(config), /还原原来的主密钥/);
  assert.throws(() => openStore(config), /主密钥文件缺失/);
  assert.ok(!existsSync(config.keyFile));
  writeFileSync(config.keyFile, randomBytes(32), { mode: 0o600 });
  assert.throws(() => openStore(config), /另一把主密钥/);
  assert.throws(() => verifyAudit(config), /另一把主密钥/);
});

test('同步更新整体替换状态，关联数据校验和主密钥重开均有效', (t) => {
  const config = fixture(t);
  initKey(config);
  const store = openStore(config);
  t.after(() => store.close());
  const plaintext = randomBytes(30).toString('base64url');
  const envelope = store.seal(plaintext, 'amt:test-device');
  assert.notEqual(envelope, store.seal(plaintext, 'amt:test-device'));
  assert.equal(store.unseal(envelope, 'amt:test-device').toString('utf8'), plaintext);
  assert.throws(() => store.unseal(envelope, 'amt:other-device'), /无法验证/);
  const parts = envelope.split('.');
  parts[3] = (parts[3][0] === 'A' ? 'B' : 'A') + parts[3].slice(1);
  assert.throws(() => store.unseal(parts.join('.'), 'amt:test-device'), /无法验证/);
  assert.throws(() => store.update((draft) => {
    draft.devices.push({ id: 'discard' });
    throw new Error('test abort');
  }), /test abort/);
  assert.throws(() => store.update(() => store.update(() => {})), /嵌套/);
  assert.throws(() => store.update(() => store.close()), /不能关闭/);
  assert.throws(() => store.update(async (draft) => {
    draft.devices.push({ id: 'discard' });
    throw new Error('test asynchronous abort');
  }), /必须同步/);
  assert.deepEqual(store.state.devices, []);
  assert.equal(store.update((draft) => {
    draft.devices.push({ id: 'test-device', envelope });
    return 'saved';
  }), 'saved');
  assert.throws(() => store.state.devices.push({ id: 'discard' }), TypeError);
  const raw = readFileSync(join(config.dataDir, 'state.json'), 'utf8');
  assert.ok(!raw.includes(plaintext));
  assert.ok(raw.includes(envelope));
  store.close();
  const reopened = openStore(config);
  t.after(() => reopened.close());
  assert.equal(reopened.state.devices.length, 1);
  assert.equal(reopened.unseal(reopened.state.devices[0].envelope, 'amt:test-device').toString('utf8'), plaintext);
});

test('数据目录跨进程互斥，进程异常结束后可以重新取得锁', { timeout: 15_000 }, async (t) => {
  const config = fixture(t);
  initKey(config);
  const moduleUrl = new URL('../store.mjs', import.meta.url).href;
  const script = `
    const { openStore } = await import(process.argv[1]);
    const store = openStore(JSON.parse(process.argv[2]));
    store.update((draft) => { draft.settings.marker = 1; });
    console.log('ready');
    setInterval(() => {}, 60_000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, moduleUrl, JSON.stringify(config)], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill('SIGKILL'); await exited; });
  await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('持锁进程提前退出'); })]);
  assert.throws(() => openStore(config), /已有进程在写入/);
  assert.throws(() => withStoreLock(config.dataDir, () => {}), /已有进程在写入/);
  child.kill('SIGKILL');
  await exited;
  const reopened = openStore(config);
  t.after(() => reopened.close());
  assert.equal(reopened.state.settings.marker, 1);
  assert.throws(() => openStore(config), /已有进程在写入/);
  reopened.close();
  let complete;
  const protectedWork = withStoreLock(config.dataDir, () => new Promise((resolve) => { complete = resolve; }));
  assert.throws(() => openStore(config), /已有进程在写入/);
  complete(7);
  assert.equal(await protectedWork, 7);
  openStore(config).close();
});

test('审计分页及筛选限制非管理员，CSV 转义并移除敏感字段', async (t) => {
  const { config, audit } = startFixture(t);
  const fake = randomBytes(25).toString('base64url');
  const login = record(audit, { details: { safe: { password: fake, nested: [{ csrfToken: fake, ok: true }] }, privateCookie: fake } });
  record(audit, { user: 'sam', type: 'power', deviceId: 'second', summary: '执行电源操作' });
  record(audit, { user: null, type: 'denied', ok: false });
  const power = record(audit, {
    type: 'power', deviceId: 'example', deviceName: '台式机,"一"', summary: '=2*3\n第二行',
  });
  assert.deepEqual(audit.query(new URLSearchParams('pageSize=1'), 'alex'), { items: [power], total: 2, page: 1, pageSize: 1 });
  assert.deepEqual(audit.query(new URLSearchParams('page=2&pageSize=1'), 'alex').items, [login]);
  assert.equal(audit.query(new URLSearchParams('user=sam'), 'alex').total, 0);
  assert.equal(audit.query(new URLSearchParams('user=sam'), null).total, 1);
  const query = new URLSearchParams({ since: '2000-01-01T00:00:00Z', type: 'login.ok,power' });
  assert.equal(audit.query(query, null).total, 3);
  assert.equal(audit.query(new URLSearchParams('since=2099-01-01T00%3A00%3A00Z'), null).total, 0);
  assert.throws(() => audit.query(new URLSearchParams('page=0'), null), { code: 'validation' });
  const exportCsv = await readCsv(audit.csv(new URLSearchParams('deviceId=example&page=2&pageSize=1')));
  assert.match(exportCsv, /"台式机,""一"""/);
  assert.match(exportCsv, /"'=2\*3\n第二行"/);
  assert.ok(!(await readCsv(audit.csv(new URLSearchParams()))).includes(fake));
  assert.ok(!auditFiles(config).some((file) => readFileSync(file, 'utf8').includes(fake)));
  assert.deepEqual(login.details, { safe: { nested: [{ ok: true }] } });
  assert.equal(audit.query(new URLSearchParams(), null).total, 4);
  assert.deepEqual(verifyAudit(config), { records: 3, lastSequence: 3 });
  audit.close();
  assert.deepEqual(verifyAudit(config), { records: 3, lastSequence: 3, anonymousRecords: 1, anonymousLastSequence: 0 });
});

test('匿名失败在同一窗口按来源和类别合并，重开后归属及次数仍正确', async (t) => {
  const start = Date.parse('2026-01-01T10:00:00.000Z');
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const { config, store, audit: initial } = startFixture(t);
  let audit = initial;
  const params = new URLSearchParams('type=login.fail');
  const scoped = (id, username) => audit.query(params, { id, username });
  const failure = (uid, user, route) => audit.anonymous({ type: 'login.fail', uid, user, ip: '192.0.2.14', details: { route } });
  failure('uid-alex', 'alex', 'POST /api/auth/login');
  failure('uid-sam', 'sam', 'POST /api/auth/totp');
  failure('uid-alex', 'alex', 'POST /api/auth/login');
  failure(null, null, 'POST /api/auth/login');
  assert.deepEqual(verifyAudit(config), { records: 0, lastSequence: 0 });
  assert.equal(audit.query(params, null).total, 1);
  const [own] = scoped('uid-alex', 'alex').items;
  assert.equal(own.user, null);
  assert.equal(own.ip, '192.0.2.14');
  assert.deepEqual(own.details, { account: 'alex', route: 'POST /api/auth/login', count: 2 });
  assert.equal(scoped('other-uid', 'alex').total, 0);
  assert.equal((await readCsv(audit.csv(params))).includes('uid-alex'), false);
  initial.close();
  const checkpoint = join(config.dataDir, 'audit-anon-checkpoint.json');
  const pending = readFileSync(checkpoint);
  assert.deepEqual(verifyAudit(config), { records: 0, lastSequence: 0, anonymousRecords: 1, anonymousLastSequence: 0 });

  audit = openAudit(config, store);
  try {
    now += 20_000;
    failure('uid-sam', 'sam', 'POST /api/auth/totp');
    const [aggregate] = audit.query(params, null).items;
    assert.equal(aggregate.id, own.id);
    assert.equal(aggregate.details.count, 5);
    assert.deepEqual(aggregate.details.accounts, [{ account: 'alex', count: 2 }, { account: 'sam', count: 2 }]);
    assert.deepEqual(scoped('uid-sam', 'sam').items[0].details, { account: 'sam', route: 'POST /api/auth/totp', count: 2 });
    now = start + 60_000;
  } finally {
    audit.close();
  }
  // 模拟完整匿名追加已写入、检查点还未切换时中断。
  writeFileSync(checkpoint, pending);
  assert.deepEqual(verifyAudit(config), { records: 0, lastSequence: 0, anonymousRecords: 1, anonymousLastSequence: 1 });
  audit = openAudit(config, store);
  try {
    assert.equal(audit.query(params, null).total, 1);
    assert.equal(audit.query(params, null).items[0].details.count, 5);
  } finally {
    audit.close();
  }
  const verifier = new URL('../../tools/verify-audit.mjs', import.meta.url);
  const checked = spawnSync(process.execPath, [
    verifier.pathname, '--data-dir', config.dataDir, '--key-file', config.keyFile,
  ], { encoding: 'utf8' });
  assert.equal(checked.status, 0);
  assert.match(checked.stdout, /匿名审计校验通过/);
  const [file] = readdirSync(config.dataDir).filter((name) => /^audit-anon\.[0-9]{16}\.jsonl$/.test(name));
  const path = join(config.dataDir, file);
  const bytes = readFileSync(path, 'utf8');
  writeFileSync(path, bytes.replace('192.0.2.14', '192.0.2.15'));
  assert.throws(() => verifyAudit(config), /audit-anon\..*第 1 行/);
});

test('匿名桶和磁盘轮转有独立上限，关闭后两个拒绝分区均可校验', (t) => {
  let now = Date.parse('2026-01-01T10:00:00.000Z');
  t.mock.method(Date, 'now', () => now);
  const { config, store, audit: initial } = startFixture(t, { auditMaxBytes: 8192 });
  const primary = record(initial, { uid: 'principal', type: 'advanced.op', details: { method: 'GetStatus' } });
  for (let i = 0; i < 8; i++) initial.denial({ type: 'denied', uid: 'principal', user: 'alex',
    ip: '192.0.2.1', details: { route: 'POST /api/devices/:id/power', error: 'forbidden' } });
  assert.deepEqual(verifyAudit(config), { records: 1, lastSequence: 1 });
  const { items, total } = initial.query(new URLSearchParams(), { id: 'principal', username: 'alex' });
  assert.equal(total, 2);
  assert.equal(items.find(row => row.type === 'denied').details.count, 8);
  assert.equal(initial.query(new URLSearchParams(), { id: 'impostor', username: 'alex' }).total, 0);
  initial.close();
  assert.deepEqual(verifyAudit(config), { records: 1, lastSequence: 1, denialRecords: 1 });

  const scoped = new URLSearchParams('type=advanced.op');
  for (let minute = 0; minute < 18; minute++) {
    const audit = openAudit(config, store);
    try {
      for (let source = 1; source <= 128; source++) {
        audit.anonymous({ type: 'denied', ip: '198.51.100.' + source,
          details: { route: 'GET /api/devices', error: 'unauthenticated' } });
      }
      assert.deepEqual(audit.query(scoped, null).items, [primary]);
      now += 60_000;
    } finally {
      audit.close();
    }
  }
  const diskBytes = readdirSync(config.dataDir).filter((name) => name.startsWith('audit-anon'))
    .reduce((sum, name) => sum + lstatSync(join(config.dataDir, name)).size, 0);
  assert.ok(diskBytes <= 1024 * 1024);
  const verified = verifyAudit(config);
  assert.equal(verified.records, 1);
  assert.equal(verified.denialRecords, 1);
  assert.equal(verified.anonymousLastSequence, 18 * 97);
  assert.ok(verified.anonymousRecords < verified.anonymousLastSequence);
});

test('已认证拒绝按账号、来源和类别合并，溢出及轮转不影响其他账号', async (t) => {
  let now = Date.parse('2026-01-01T10:00:00.000Z');
  t.mock.method(Date, 'now', () => now);
  const { config, store, audit: initial } = startFixture(t, { auditMaxBytes: 4096 });
  let audit = initial;
  const primary = record(audit, { type: 'power', uid: 'uid-alex' });
  const alex = { id: 'uid-alex', username: 'alex' };
  const sam = { id: 'uid-sam', username: 'sam' };
  const filters = new URLSearchParams('type=denied');
  const event = (actor, ip, error = 'forbidden') => ({
    type: 'denied', uid: actor.id, user: actor.username, ip, deviceId: 'console-1',
    summary: '电源操作被拒绝',
    details: { route: 'POST /api/devices/:id/power', error, token: 'must-not-appear' },
  });
  const hit = (...args) => audit.denial(event(...args));
  const own = scope => audit.query(filters, scope).items;
  try {
    const first = hit(alex, '192.0.2.7');
    now += 10_000;
    audit.record(event(alex, '192.0.2.7'));
    hit(alex, '192.0.2.7', 'reauth_required');
    hit(alex, '192.0.2.8');
    hit(alex, '192.0.2.9');
    hit(alex, '192.0.2.10');
    hit(alex, '192.0.2.11');
    const other = hit(sam, '192.0.2.7');

    assert.equal(own(alex).find(row => row.id === first.id).details.count, 2);
    assert.deepEqual(own(alex).filter(row => row.details.overflow).map(row => [row.user, row.ip, row.details.count]),
      [['alex', '', 2]]);
    assert.deepEqual(own(sam).map(row => row.id), [other.id]);
    assert.deepEqual(own({ ...sam, id: 'another-account' }), []);
    const scoped = new URLSearchParams({ type: 'denied', user: 'sam', deviceId: 'console-1' });
    assert.deepEqual(audit.query(scoped, null).items.map(row => row.id), [other.id]);
    const csv = await readCsv(audit.csv(scoped));
    assert.ok(csv.includes(other.id));
    assert.ok(!csv.includes(first.id) && !csv.includes(sam.id));
    assert.ok(!(await readCsv(audit.csv(filters))).includes('must-not-appear'));
    const updated = audit.query(new URLSearchParams({ since: new Date(now).toISOString() }), alex)
      .items.find(row => row.id === first.id);
    assert.equal(updated.time, new Date(now).toISOString());
    assert.equal(updated.summary, '电源操作被拒绝');

    audit.close();
    assert.deepEqual(verifyAudit(config), { records: 1, lastSequence: 1, denialRecords: 6 });
    audit = openAudit(config, store);
    assert.equal(hit(alex, '192.0.2.7').id, first.id);
    assert.equal(own(alex).find(row => row.id === first.id).details.count, 3);

    // 分别经历正常时间窗口中的记录，不通过 HTTP 或 WebSocket 制造流量。
    for (let index = 0; index < 25; index++) {
      now += 60_000;
      hit(alex, '192.0.2.7');
    }
    audit.close();
    audit = openAudit(config, store);
    assert.ok(!own(alex).some(row => row.id === first.id));
    assert.deepEqual(own(sam).map(row => row.id), [other.id]);
    assert.deepEqual(audit.query(new URLSearchParams('type=power'), null).items, [primary]);
  } finally {
    audit.close();
  }
  const checkpoint = join(config.dataDir, 'audit-denied-checkpoint.json');
  assert.ok(lstatSync(checkpoint).size <= 4 * 1024 * 1024);
  const bytes = readFileSync(checkpoint, 'utf8');
  writeFileSync(checkpoint, bytes.replace('192.0.2.7', '192.0.2.17'));
  assert.throws(() => verifyAudit(config), /已认证拒绝记录检查点校验失败/);
  assert.throws(() => openAudit(config, store), /已认证拒绝记录检查点校验失败/);
  unlinkSync(checkpoint);
  assert.throws(() => verifyAudit(config), /已认证拒绝记录检查点缺失/);
});

test('加密备份恢复保留拒绝分区，也能读取没有该分区的 v1 备份', async (t) => {
  let now = Date.parse('2026-01-01T10:00:00.000Z');
  t.mock.method(Date, 'now', () => now);
  const config = fixture(t);
  initKey(config);
  const dir = join(config.dataDir, '..');
  const legacy = join(dir, 'legacy.bak');
  const current = join(dir, 'current.bak');
  const failure = {
    type: 'login.fail', uid: 'uid-alex', user: 'alex', ip: '192.0.2.1',
    details: { route: 'POST /api/account/reauth', phase: 'account.reauth' },
  };
  const locked = { ...failure, type: 'login.locked', summary: '连续认证失败，已锁定' };
  for (const [name, path, hasDenial] of [['legacy', legacy, false], ['current', current, true]]) {
    const store = openStore(config);
    const audit = openAudit(config, store);
    try {
      if (!hasDenial) {
        record(audit);
        audit.anonymous({ type: 'denied', ip: '192.0.2.2', details: { route: 'GET /api/devices', error: 'unauthenticated' } });
      } else {
        audit.denial(failure);
        now += 60_000;
        audit.denial(locked);
      }
    } finally {
      try { audit.close(); } finally { store.close(); }
    }
    await backupData(config.dataDir, path, config.keyFile);
    const restored = { ...config, dataDir: join(dir, `restored-${name}`) };
    await restoreData(path, restored.dataDir, restored.keyFile);
    const checked = verifyAudit(restored);
    assert.equal(checked.records, 1);
    assert.equal(checked.anonymousRecords, 1);
    assert.equal(checked.denialRecords, hasDenial ? 2 : undefined);
    const restoredStore = openStore(restored);
    const restoredAudit = openAudit(restored, restoredStore);
    try {
      const { items } = restoredAudit.query(new URLSearchParams('type=login.fail'), { id: 'uid-alex', username: 'alex' });
      assert.equal(items.length, hasDenial ? 1 : 0);
      if (hasDenial) {
        assert.deepEqual(items[0].details, { route: 'POST /api/account/reauth', phase: 'account.reauth', count: 1 });
        const [pending] = restoredAudit.query(new URLSearchParams('type=login.locked'), null).items;
        assert.equal(pending.summary, locked.summary);
        const merged = restoredAudit.denial(locked);
        assert.equal(merged.id, pending.id);
        assert.equal(merged.details.count, 2);
      }
    } finally {
      try { restoredAudit.close(); } finally { restoredStore.close(); }
    }
  }
});

test('查询从元数据算总数，仅按分页读取并校验需要的磁盘记录', (t) => {
  let now = Date.parse('2026-01-01T10:00:00.000Z');
  t.mock.method(Date, 'now', () => now);
  const { config, audit } = startFixture(t);
  record(audit);
  const [older] = auditFiles(config);
  now += day;
  const newest = record(audit, { uid: 'principal' });
  chmodSync(older, 0o400);
  try {
    assert.deepEqual(audit.query(new URLSearchParams('pageSize=1'), null), { items: [newest], total: 2, page: 1, pageSize: 1 });
    assert.throws(() => audit.query(new URLSearchParams('page=2&pageSize=1'), null), { status: 503, code: 'internal' });
  } finally {
    chmodSync(older, 0o600);
  }
  assert.deepEqual(verifyAudit(config), { records: 2, lastSequence: 2 });
});

test('CSV 快照在追加和轮转时保留原顺序及记录边界', async (t) => {
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  t.mock.method(Date, 'now', () => now);
  const { config, audit } = startFixture(t, { auditMaxBytes: 4096, auditRetentionDays: 1 });
  record(audit);
  now += day;
  record(audit);
  const params = new URLSearchParams();
  const original = audit.query(params, null).items.map(({ id }) => id);
  const paths = auditFiles(config);
  assert.equal(paths.length, 2);
  const csv = audit.csv(params);
  t.after(() => csv.destroy());
  const appended = record(audit);
  assert.deepEqual(auditFiles(config), paths);
  now += 2 * day;
  record(audit);
  assert.ok(!audit.query(params, null).items.some(({ id }) => original.includes(id)));
  assert.ok(paths.every(existsSync));
  assert.ok(logBytes(config) <= config.auditMaxBytes);

  const rows = (await readCsv(csv)).trimEnd().split('\r\n').slice(1);
  assert.deepEqual(rows.map((row) => row.split(',', 1)[0]), original);
  assert.ok(rows.every((row) => !row.includes(appended.id)));
  assert.ok(paths.every((file) => !existsSync(file)));
  assert.ok(logBytes(config) <= config.auditMaxBytes);
  assert.equal(verifyAudit(config).lastSequence, original.length + 2);
});

test('背压期间只允许一个 CSV 导出，中断立即释放轮转分段', async (t) => {
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  t.mock.method(Date, 'now', () => now);
  const { config, audit } = startFixture(t, { auditMaxBytes: 128 * 1024, auditRetentionDays: 1 });
  const largeDetails = { blocks: Array(15).fill('测'.repeat(160)) };
  for (let index = 0; index < 8; index++) record(audit, { details: largeDetails });
  const [oldest] = auditFiles(config);
  const params = new URLSearchParams();
  const csv = audit.csv(params);
  const released = new Promise((resolve) => csv.once('close', resolve));
  const controller = new AbortController();
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  let chunks = 0;
  const sink = new Writable({ highWaterMark: 1, write(_chunk, _encoding, done) {
    if (++chunks === 1) done();
    else started();
  } });
  const transfer = pipeline(csv, sink, { signal: controller.signal });
  const aborted = assert.rejects(transfer, { name: 'AbortError' });
  try {
    await waiting;
    assert.ok(sink.writableNeedDrain);
    assert.throws(() => audit.csv(params), { status: 429, code: 'rate_limited' });
    now += 2 * day;
    record(audit);
    assert.equal(verifyAudit(config).records, 1);
    assert.ok(existsSync(oldest));
    assert.ok(logBytes(config) <= config.auditMaxBytes);
  } finally {
    controller.abort();
    await aborted;
    await released;
  }
  assert.ok(!existsSync(oldest));
  assert.ok(logBytes(config) <= config.auditMaxBytes);
  audit.assertWritable();
  const empty = await readCsv(audit.csv(new URLSearchParams('type=denied')));
  assert.equal(empty.split('\r\n').length, 2);
});

test('达到物理日志上限时关闭阻塞导出，优先追加新记录', async (t) => {
  const { config, audit } = startFixture(t, { auditMaxBytes: 64 * 1024 });
  const largeDetails = { blocks: Array(15).fill('测'.repeat(160)) };
  for (let index = 0; index < 8; index++) record(audit, { details: largeDetails });
  const [oldest] = auditFiles(config);
  const params = new URLSearchParams();
  const csv = audit.csv(params);
  t.after(() => csv.destroy());
  const released = new Promise((resolve) => csv.once('close', resolve));
  let newest;
  for (let index = 0; index < 12; index++) {
    newest = record(audit, { details: largeDetails });
    assert.ok(logBytes(config) <= config.auditMaxBytes);
  }
  assert.ok(csv.destroyed);
  await released;
  assert.ok(!existsSync(oldest));
  assert.equal(audit.query(params, null).items[0].id, newest.id);
  assert.equal(verifyAudit(config).lastSequence, 20);
  assert.ok((await readCsv(audit.csv(params))).includes(newest.id));
});

test('轮转维持总大小上限和验证连续性，重启清除超过保留期的数据', (t) => {
  const started = Date.parse('2026-01-01T00:00:00.000Z');
  let now = started;
  t.mock.method(Date, 'now', () => now);
  const { config, audit, store } = startFixture(t, { auditMaxBytes: 4096, auditRetentionDays: 2 });
  for (let index = 0; index < 36; index++) {
    record(audit, { details: { index } });
    assert.ok(auditFiles(config).reduce((bytes, file) => bytes + lstatSync(file).size, 0) <= config.auditMaxBytes);
  }
  const verified = verifyAudit(config);
  assert.equal(verified.lastSequence, 36);
  assert.ok(verified.records > 1 && verified.records < 36);
  now = started + 3 * day;
  assert.equal(audit.query(new URLSearchParams(), null).total, 0);
  audit.close();
  const reopened = openAudit(config, store);
  t.after(() => reopened.close());
  assert.equal(auditFiles(config).length, 0);
  assert.deepEqual(verifyAudit(config), { records: 0, lastSequence: 36 });
  record(reopened);
  assert.deepEqual(verifyAudit(config), { records: 1, lastSequence: 37 });
});

test('最小审计容量下截短详情仍保留可关联的意图和结果', t => {
  const { config, audit } = startFixture(t, { auditMaxBytes: 4096 });
  const long = '审计详情'.repeat(128);
  const details = {
    operationId: '10000000-0000-4000-8000-000000000000', object: 'AMT_GeneralSettings', method: 'Put',
    changes: Array.from({ length: 5 }, () => ({ before: long, after: long })),
  };
  audit.record({ type: 'advanced.op', summary: '修改设置（等待结果）', details: { ...details, phase: 'requested' } });
  audit.record({ type: 'advanced.op', summary: '修改设置', details: { ...details, phase: 'result', outcome: 'unknown', status: 504 }, ok: false });
  const { changes, ...prefix } = details;
  const { items } = audit.query(new URLSearchParams('type=advanced.op'), null);
  assert.deepEqual(items.map(row => row.details), [
    { ...prefix, phase: 'result', outcome: 'unknown', status: 504, truncated: true },
    { ...prefix, phase: 'requested', truncated: true },
  ]);
  assert.equal(verifyAudit(config).records, 2);
});

test('恢复未完成追加并发现截短、篡改及全量删除，命令返回正确退出码', (t) => {
  const { config, store, audit } = startFixture(t);
  const checkpointPath = join(config.dataDir, 'audit-checkpoint.json');
  record(audit);
  const previous = readFileSync(checkpointPath);
  record(audit, { summary: '确认操作' });
  audit.close();
  const [log] = auditFiles(config);
  const original = readFileSync(log, 'utf8');
  writeFileSync(checkpointPath, previous);
  appendFileSync(log, '{"id":"incomplete');
  assert.throws(() => verifyAudit(config), /未完成/);
  const reopened = openAudit(config, store);
  reopened.close();
  assert.equal(readFileSync(log, 'utf8'), original);
  assert.deepEqual(verifyAudit(config), { records: 2, lastSequence: 2 });

  const verifier = new URL('../../tools/verify-audit.mjs', import.meta.url);
  const runCheck = () => spawnSync(process.execPath, [
    verifier.pathname, '--data-dir', config.dataDir, '--key-file', config.keyFile,
  ], { encoding: 'utf8' });
  assert.equal(runCheck().status, 0);
  writeFileSync(log, original.replace('确认操作', '修改记录'));
  assert.throws(() => verifyAudit(config), /第 2 行/);
  const failure = runCheck();
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /第 2 行/);
  assert.throws(() => openAudit(config, store), /第 2 行/);

  writeFileSync(log, `${original.split('\n')[0]}\n`);
  assert.throws(() => verifyAudit(config), /与最近检查点不一致/);
  unlinkSync(log);
  unlinkSync(checkpointPath);
  assert.throws(() => verifyAudit(config), /审计检查点缺失/);
});

test('写出故障会使审计停止服务，重新打开后按检查点继续', (t) => {
  const { config, store, audit } = startFixture(t);
  record(audit);
  const [file] = auditFiles(config);
  chmodSync(file, 0o400);
  assert.throws(() => store.update((draft) => {
    draft.settings.change = true;
    assert.throws(() => record(audit), { status: 503, code: 'internal' });
  }), { status: 503, code: 'internal' });
  assert.equal(store.state.settings.change, undefined);
  chmodSync(file, 0o600);
  assert.throws(() => audit.assertWritable(), { status: 503, code: 'internal' });
  assert.throws(() => audit.csv(new URLSearchParams()), { status: 503, code: 'internal' });
  assert.throws(() => store.update(() => assert.fail('故障后执行了更新回调')), { status: 503, code: 'internal' });
  audit.close();
  store.update((draft) => { draft.settings.change = true; });
  const reopened = openAudit(config, store);
  t.after(() => reopened.close());
  record(reopened);
  assert.deepEqual(verifyAudit(config), { records: 2, lastSequence: 2 });
  assert.equal(store.state.settings.change, true);
});
