import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { on } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import WebSocket from 'ws';
import { ns, resourceUri, soapDocument } from '../amt/soap.mjs';
import { totpCode } from '../identity-crypto.mjs';
import { startDemo } from '../../tools/demo.mjs';

const foreignOrigin = 'https://other.invalid';
const timeout = 20_000;

function sessionClient(origin) {
  const jar = new Map();
  let csrf;
  const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');

  async function request(method, path, expected, { body, from = origin } = {}) {
    const headers = { cookie: cookie(), origin: from };
    if (csrf) headers['x-csrf-token'] = csrf;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(origin + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual', signal: AbortSignal.timeout(5_000),
    });
    for (const setCookie of response.headers.getSetCookie()) {
      const pair = setCookie.split(';', 1)[0];
      const split = pair.indexOf('=');
      const key = pair.slice(0, split);
      const value = pair.slice(split + 1);
      if (value) jar.set(key, value);
      else jar.delete(key);
    }
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path.split('?')[0]}`);
    return response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text;
  }

  async function refresh() {
    const session = await request('GET', '/api/session', 200);
    csrf = session.csrfToken;
    return session;
  }

  return { origin, cookie, refresh, request };
}

function decodeBase32(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map(char => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g).map(byte => Number.parseInt(byte, 2)));
}

async function enroll(client) {
  const { user } = await client.refresh();
  assert.equal(user.mustEnrollTotp, true);
  const setup = await client.request('POST', '/api/account/totp/setup', 200);
  const code = totpCode(decodeBase32(setup.secret), Date.now());
  const { recoveryCodes } = await client.request('POST', '/api/account/totp/enable', 200, { body: { code } });
  assert.equal((await client.refresh()).user.mustEnrollTotp, false);
  return recoveryCodes[0];
}

async function demoFixture(t, relay) {
  const directory = await mkdtemp(join(tmpdir(), 'amt-stream-e2e-'));
  const accountPath = join(directory, 'account.json');
  let demo;
  t.after(async () => {
    try { await demo?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  demo = await startDemo({ port: 0, accountPath, relay });
  const account = JSON.parse(await readFile(accountPath, 'utf8'));
  const admin = sessionClient(demo.app.origin);
  const login = await admin.request('POST', '/api/auth/login', 200, { body: account });
  assert.equal(login.next, 'done');
  assert.equal((await admin.request('GET', '/api/devices', 403)).error, 'setup_required');
  const recoveryCode = await enroll(admin);
  return { device: demo.device, admin, account, recoveryCode, runtime: demo.app.runtime };
}

async function addUser(admin, role) {
  const username = `${role}${randomBytes(4).toString('hex')}`;
  const { tempPassword } = await admin.request('POST', '/api/users', 201, {
    body: { username, role, displayName: role },
  });
  const client = sessionClient(admin.origin);
  const login = await client.request('POST', '/api/auth/login', 200, {
    body: { username, password: tempPassword },
  });
  assert.equal(login.next, 'done');
  assert.equal((await client.refresh()).user.mustChangePassword, true);
  await client.request('POST', '/api/account/password', 204, {
    body: { current: tempPassword, next: randomBytes(24).toString('base64url') },
  });
  await enroll(client);
  return client;
}

function upgrade(t, client, path, from = client.origin) {
  const url = new URL(path, client.origin);
  url.protocol = 'ws:';
  const socket = new WebSocket(url, {
    origin: from, headers: { cookie: client.cookie() }, handshakeTimeout: 5_000,
  });
  const messages = on(socket, 'message', { close: ['close'] });
  const closed = new Promise(resolve => socket.once('close', code => resolve(code)));
  const status = new Promise(resolve => {
    socket.once('open', () => resolve(101));
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode);
      socket.terminate();
    });
    socket.on('error', () => resolve(0));
  });
  let pending = Buffer.alloc(0);
  t.after(() => {
    socket.terminate();
    void messages.return();
  });

  async function message(binary) {
    const frame = await messages.next();
    assert.equal(frame.done, false, 'WebSocket 提前关闭');
    const [data, isBinary] = frame.value;
    assert.equal(isBinary, binary);
    return binary ? data : JSON.parse(data.toString());
  }

  async function read(length) {
    while (pending.length < length) pending = Buffer.concat([pending, await message(true)]);
    const result = pending.subarray(0, length);
    pending = pending.subarray(length);
    return result;
  }

  return { socket, status, closed, read, json: () => message(false) };
}

function issue(client, device, kind) {
  return client.request('POST', '/api/stream-tickets', 200, { body: { deviceId: device.id, kind } });
}

function streamPath(ticket) {
  return '/api/stream?' + new URLSearchParams({ ticket });
}

async function connect(t, client, device, kind) {
  const { ticket } = await issue(client, device, kind);
  const stream = upgrade(t, client, streamPath(ticket));
  assert.equal(await stream.status, 101);
  if (kind !== 'advanced') assert.deepEqual(await stream.json(), { state: 'ready' });
  return stream;
}

test('验收 1、2、6、8 · 真实入口的登录、来源、角色和设备目标限制', { timeout }, async t => {
  const { device, admin } = await demoFixture(t);
  const guest = sessionClient(admin.origin);
  const legacy = `/legacy/?device=${device.id}&panel=8&embed=1`;
  for (const path of ['/api/devices', `/api/devices/${device.id}/hardware`, '/api/active-sessions', '/api/audit', '/api/system', legacy]) {
    assert.equal((await guest.request('GET', path, 401)).error, 'unauthenticated');
  }
  const streamRequest = { deviceId: device.id, kind: 'desktop' };
  assert.equal((await guest.request('POST', '/api/stream-tickets', 401, { body: streamRequest })).error, 'unauthenticated');
  const initialTicket = await issue(admin, device, 'desktop');
  assert.equal(await upgrade(t, guest, streamPath(initialTicket.ticket)).status, 401);

  const csrf = await admin.request('POST', '/api/stream-tickets', 403, { from: foreignOrigin, body: streamRequest });
  assert.equal(csrf.error, 'csrf');
  assert.equal(await upgrade(t, admin, streamPath(initialTicket.ticket), foreignOrigin).status, 403);

  const viewer = await addUser(admin, 'viewer');
  const operator = await addUser(admin, 'operator');
  assert.equal((await viewer.request('GET', '/api/devices', 200))[0].id, device.id);
  assert.equal((await viewer.request('POST', `/api/devices/${device.id}/power`, 403, { body: { action: 'on' } })).error, 'forbidden');
  assert.equal((await viewer.request('POST', '/api/stream-tickets', 403, { body: streamRequest })).error, 'forbidden');
  assert.equal(await upgrade(t, viewer, streamPath(initialTicket.ticket)).status, 401);

  assert.equal((await operator.request('GET', legacy, 403)).error, 'forbidden');
  assert.equal((await operator.request('GET', '/api/users', 403)).error, 'forbidden');
  assert.equal((await operator.request('POST', '/api/devices', 403, { body: {} })).error, 'forbidden');
  assert.equal((await operator.request('PATCH', `/api/devices/${device.id}`, 403, { body: { name: '测试改名' } })).error, 'forbidden');
  assert.equal((await operator.request('DELETE', `/api/devices/${device.id}`, 403)).error, 'forbidden');
  assert.equal((await operator.request('POST', '/api/stream-tickets', 403, {
    body: { deviceId: device.id, kind: 'advanced' },
  })).error, 'forbidden');

  const targetOverride = { host: '127.0.0.1', port: Number(new URL(admin.origin).port) };
  const oldRelay = '/webrelay.ashx?' + new URLSearchParams(targetOverride);
  await admin.request('GET', oldRelay, 404);
  assert.equal(await upgrade(t, admin, oldRelay).status, 404);
  const override = await admin.request('POST', '/api/stream-tickets', 422, { body: { ...streamRequest, ...targetOverride } });
  assert.equal(override.error, 'validation');
  const { ticket } = await issue(admin, device, 'desktop');
  const targetQuery = '&' + new URLSearchParams(targetOverride);
  assert.equal(await upgrade(t, admin, streamPath(ticket) + targetQuery).status, 401);

  const denials = await admin.request('GET', '/api/audit?type=denied&pageSize=100', 200);
  const hasCsrfDenial = route => denials.items.some(({ details }) => details.error === 'csrf' &&
    (details.route === route || details.routes?.some(item => item.route === route && item.count > 0)));
  assert.ok(hasCsrfDenial('POST /api/stream-tickets'));
  assert.ok(hasCsrfDenial('WS /api/stream'));
});

test('真实 WebSocket 仅在签发会话内消费一次短时票据', { timeout }, async t => {
  const { device, admin, account, recoveryCode } = await demoFixture(t, { ticketMs: 1000 });
  const second = sessionClient(admin.origin);
  assert.equal((await second.request('POST', '/api/auth/login', 200, { body: account })).next, 'totp');
  assert.equal((await second.request('POST', '/api/auth/totp', 200, { body: { recoveryCode } })).next, 'done');
  await second.refresh();

  const first = await issue(admin, device, 'terminal');
  assert.equal(await upgrade(t, second, streamPath(first.ticket)).status, 401);

  const { ticket } = await issue(admin, device, 'terminal');
  const concurrent = await issue(admin, device, 'terminal');
  const live = upgrade(t, admin, streamPath(ticket));
  assert.equal(await live.status, 101);
  assert.deepEqual(await live.json(), { state: 'ready' });
  assert.equal(await upgrade(t, admin, streamPath(ticket)).status, 401);

  const competing = upgrade(t, admin, streamPath(concurrent.ticket));
  assert.equal(await competing.status, 101);
  assert.equal(await competing.closed, 4409);
  const denied = await admin.request('POST', '/api/stream-tickets', 409, { body: { deviceId: device.id, kind: 'terminal' } });
  assert.equal(denied.error, 'busy');

  const expired = await issue(admin, device, 'desktop');
  const expiry = Date.parse(expired.expiresAt);
  assert.ok(Number.isFinite(expiry));
  await setTimeout(Math.max(0, expiry - Date.now()) + 20);
  assert.equal(await upgrade(t, admin, streamPath(expired.ticket)).status, 401);
  live.socket.close(1000);
  assert.equal(await live.closed, 1000);
});

function command(code, length, sequence = 0) {
  const packet = Buffer.alloc(length);
  packet[0] = code;
  packet.writeUInt32LE(sequence, 4);
  return packet;
}

async function playDesktop(stream) {
  const { socket, read } = stream;
  assert.equal((await read(12)).toString('ascii'), 'RFB 004.000\n');
  socket.send(Buffer.from('RFB 003.008\n'));
  assert.deepEqual(await read(2), Buffer.from([1, 1]));
  socket.send(Buffer.from([1]));
  assert.equal((await read(4)).readUInt32BE(), 0);
  socket.send(Buffer.from([1]));
  const init = await read(24);
  assert.equal(init.readUInt16BE(0), 640);
  assert.equal(init.readUInt16BE(2), 384);
  assert.equal((await read(init.readUInt32BE(20))).toString(), 'Fake AMT desktop');
  socket.send(Buffer.from([2, 0, 0, 2, 0, 0, 0, 16, 0, 0, 0, 0]));
  socket.send(Buffer.from([3, 0, 0, 0, 0, 0, 0x02, 0x80, 0x01, 0x80]));
  const framebuffer = await read(4);
  assert.equal(framebuffer[0], 0);
  assert.ok(framebuffer.readUInt16BE(2) > 0);
}

async function playTerminal(stream) {
  const banner = Buffer.from('\r\nFake AMT serial console\r\n> ');
  assert.deepEqual(await stream.read(banner.length), banner);
  const input = Buffer.from('tty demo\r\n');
  stream.socket.send(input);
  assert.deepEqual(await stream.read(input.length), input);
}

async function playMedia(stream) {
  stream.socket.send(command(0x40, 18));
  assert.equal((await stream.read(30))[0], 0x41);
  const enable = command(0x48, 13, 1);
  enable[8] = 3;
  enable.writeUInt32LE(0x19, 9);
  stream.socket.send(enable);
  const status = await stream.read(13);
  assert.equal(status[0], 0x49);
  assert.equal(status[8], 3);
  assert.equal(status.readUInt32LE(9), 1);

  const drive = await stream.read(28);
  assert.equal(drive[0], 0x50);
  assert.equal(drive[14], 0xb0);
  const data = command(0x54, 34, 2);
  data[3] = 2;
  data.writeUInt16LE(2048, 9);
  stream.socket.send(Buffer.concat([data, Buffer.alloc(2048, 0x71)]));
  assert.equal((await stream.read(28))[14], 0xa0);
}

function soap(resourceName, action, body) {
  const resource = resourceUri(resourceName);
  const header = `<a:Action>${action}</a:Action><a:To>/wsman</a:To>` +
    `<w:ResourceURI>${resource}</w:ResourceURI><a:MessageID>uuid:${randomUUID()}</a:MessageID>`;
  return soapDocument(header, body);
}

async function advancedRequest(stream, body) {
  stream.socket.send(JSON.stringify({ body }));
  return stream.json();
}

async function playAdvanced(stream) {
  const result = await advancedRequest(stream, soap('AMT_GeneralSettings', `${ns.transfer}/Get`, ''));
  assert.equal(result.status, 200);
  assert.match(result.body, /AMT_GeneralSettings/);

  // 在本地假设备验证守卫拒绝策略中的操作，动作不会被转发。
  const setup = 'AMT_SetupAndConfigurationService';
  const unprovision = soap(setup, `${resourceUri(setup)}/Unprovision`, `<m:Unprovision_INPUT xmlns:m="${resourceUri(setup)}"/>`);
  assert.equal((await advancedRequest(stream, unprovision)).status, 403);

  const boot = 'AMT_BootSettingData';
  for (const operation of ['SecureErase', 'PlatformErase']) {
    const erase = soap(boot, `${ns.transfer}/Put`,
      `<m:${boot} xmlns:m="${resourceUri(boot)}"><m:${operation}>true</m:${operation}></m:${boot}>`);
    assert.equal((await advancedRequest(stream, erase)).status, 403);
  }
}

async function waitForIdle(client) {
  const deadline = performance.now() + 2_000;
  while (true) {
    const active = await client.request('GET', '/api/active-sessions', 200);
    if (active.length === 0) return;
    assert.ok(performance.now() < deadline, '服务端尚未回收已关闭的连接');
    await setTimeout(20);
  }
}

test('验收 13 · 四种流通过真实入口，记录连接并允许管理员踢人', { timeout }, async t => {
  const { device, admin, account } = await demoFixture(t);
  const operator = await addUser(admin, 'operator');
  const desktop = await connect(t, admin, device, 'desktop');
  const terminal = await connect(t, operator, device, 'terminal');
  const media = await connect(t, admin, device, 'media');
  const advanced = await connect(t, admin, device, 'advanced');
  await Promise.all([playDesktop(desktop), playTerminal(terminal), playMedia(media), playAdvanced(advanced)]);

  const all = await admin.request('GET', '/api/active-sessions', 200);
  assert.deepEqual(all.map(entry => entry.kind).sort(), ['advanced', 'desktop', 'media', 'terminal']);
  assert.ok(all.every(entry => entry.deviceId === device.id));
  const overflow = await admin.request('POST', '/api/stream-tickets', 409, { body: { deviceId: device.id, kind: 'advanced' } });
  assert.equal(overflow.error, 'busy');
  const own = await operator.request('GET', '/api/active-sessions', 200);
  assert.deepEqual(own.map(entry => entry.kind), ['terminal']);
  const adminDesktop = all.find(entry => entry.kind === 'desktop');
  await operator.request('DELETE', `/api/active-sessions/${adminDesktop.id}`, 404);
  await admin.request('DELETE', `/api/active-sessions/${own[0].id}`, 204);
  assert.equal(await terminal.closed, 4423);
  assert.deepEqual(await operator.request('GET', '/api/active-sessions', 200), []);

  for (const stream of [desktop, media, advanced]) stream.socket.close(1000);
  await Promise.all([desktop.closed, media.closed, advanced.closed]);
  await waitForIdle(admin);
  const audit = await admin.request('GET', '/api/audit?type=session.start,session.end,denied&pageSize=100', 200);
  const starts = audit.items.filter(entry => entry.type === 'session.start' && entry.deviceId === device.id);
  const ends = audit.items.filter(entry => entry.type === 'session.end' && entry.deviceId === device.id);
  assert.equal(starts.length, 4);
  assert.equal(ends.length, 4);
  assert.ok(ends.every(entry => entry.details.durationMs >= 0 && entry.details.bytesIn > 0 && entry.details.bytesOut > 0));
  assert.ok(ends.some(entry => entry.details.reason === 'kicked' && entry.user === own[0].user));
  const blocked = audit.items.filter(entry => entry.type === 'denied' && entry.details.error === 'destructive_operation');
  assert.equal(blocked.reduce((total, entry) => total + entry.details.count, 0), 3);
  assert.ok(blocked.every(entry => entry.user === account.username && entry.deviceId === device.id && !entry.ok &&
    entry.details.route === 'WS /api/stream' && entry.details.kind === 'advanced'));
});

const minute = 60_000;

test('验收 18、22 · 流安静十分钟后仍可用，三类正常断开的审计均成功', { timeout }, async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device, admin } = await demoFixture(t, { connectTimeoutMs: 200 });
  const desktop = await connect(t, admin, device, 'desktop');
  const terminal = await connect(t, admin, device, 'terminal');
  const advanced = await connect(t, admin, device, 'advanced');

  now += 10 * minute + 1;
  await setTimeout(420);
  assert.ok([desktop, terminal, advanced].every(stream => stream.socket.readyState === WebSocket.OPEN));
  await playTerminal(terminal);
  const read = await advancedRequest(advanced, soap('AMT_GeneralSettings', `${ns.transfer}/Get`, ''));
  assert.equal(read.status, 200);

  for (const stream of [desktop, terminal]) stream.socket.close(1000);
  advanced.socket.close();
  assert.deepEqual(await Promise.all([desktop.closed, terminal.closed, advanced.closed]), [1000, 1000, 1005]);
  await waitForIdle(admin);
  const { items } = await admin.request('GET', '/api/audit?type=session.end', 200);
  assert.deepEqual(items.map(entry => entry.details.kind).sort(), ['advanced', 'desktop', 'terminal']);
  assert.ok(items.every(entry => entry.ok && entry.details.reason === 'user'));
});

test('验收 20 · GET 不延长闲置，主动触碰和已挂载镜像保持会话，卸载后重新计时', { timeout }, async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device, admin, account, recoveryCode, runtime } = await demoFixture(t, { connectTimeoutMs: 200 });
  const quiet = await connect(t, admin, device, 'terminal');
  now += 29 * minute;
  await admin.request('GET', '/api/devices', 200);
  now += minute + 1;
  await admin.request('GET', '/api/session', 401);
  assert.equal(await quiet.closed, 4401);

  const current = sessionClient(admin.origin);
  assert.equal((await current.request('POST', '/api/auth/login', 200, { body: account })).next, 'totp');
  await current.request('POST', '/api/auth/totp', 200, { body: { recoveryCode } });
  await current.refresh();
  const desktop = await connect(t, current, device, 'desktop');
  await playDesktop(desktop);
  for (let step = 0; step < 2; step++) {
    now += 23 * minute;
    await current.request('POST', '/api/session/touch', 204);
    await setTimeout(220);
    assert.equal(desktop.socket.readyState, WebSocket.OPEN);
  }

  const media = await connect(t, current, device, 'media');
  const mountId = runtime.active.list().find(entry => entry.kind === 'media').id;
  assert.equal(runtime.active.isMediaMounted(mountId), false);
  await playMedia(media);
  assert.equal(runtime.active.isMediaMounted(mountId), true);
  now += 31 * minute;
  await current.request('GET', '/api/session', 200);
  assert.equal(desktop.socket.readyState, WebSocket.OPEN);
  media.socket.close(1000);
  assert.equal(await media.closed, 1000);
  const deadline = performance.now() + 2000;
  while (runtime.active.isMediaMounted(mountId)) {
    assert.ok(performance.now() < deadline, '已关闭的镜像仍被视作挂载');
    await setTimeout(10);
  }
  now += 29 * minute;
  await current.request('GET', '/api/session', 200);
  now += minute + 1;
  await current.request('GET', '/api/session', 401);
  assert.equal(await desktop.closed, 4401);
});
