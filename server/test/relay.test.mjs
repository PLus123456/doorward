import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { on, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { startFakeRedirection } from '../../tools/fake-stream.mjs';
import { createActiveRegistry } from '../active.mjs';
import { digestResponse, parseDigest } from '../amt/digest.mjs';
import { ns, resourceUri, soapDocument } from '../amt/soap.mjs';
import { AmtError, AmtTimeoutError, requestWsman } from '../amt/transport.mjs';
import { ApiError } from '../errors.mjs';
import { createRelay } from '../relay.mjs';

const testOptions = { timeout: 6000 };
const fakeServer = 'Intel(R) Active Management Technology 12.0.94';

function credentials() {
  return { username: `sim-${randomBytes(6).toString('hex')}`, password: randomBytes(24).toString('hex') };
}

function soapRequest(name, action = `${ns.transfer}/Get`, body = '') {
  return soapDocument(`<a:To>/wsman</a:To><w:ResourceURI>${resourceUri(name)}</w:ResourceURI><a:Action>${action}</a:Action>`, body);
}

function fakeManagement(secrets, { consent = false, echoSecret = false, bootSettingsUnavailable = false } = {}) {
  const calls = [];
  const realm = 'Fake AMT';
  const nonce = randomBytes(16).toString('hex');
  const code = String(randomBytes(3).readUIntBE(0, 3) % 1_000_000).padStart(6, '0');
  const storage = new Map();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const proof = parseDigest(req.headers.authorization);
    res.setHeader('Server', fakeServer);
    if (proof?.username !== secrets.username || proof.realm !== realm || proof.nonce !== nonce ||
        proof.uri !== req.url || proof.qop !== 'auth' || proof.response !== digestResponse({
          ...proof, algorithm: 'MD5', password: secrets.password, method: req.method, body,
        })) {
      res.writeHead(401, { 'WWW-Authenticate': `Digest realm="${realm}", nonce="${nonce}", qop="auth"` });
      res.end();
      return;
    }
    const xml = body.toString('utf8');
    const action = /<a:Action>([^<]+)<\/a:Action>/.exec(xml)?.[1];
    calls.push({ method: req.method, path: req.url, action });
    if (req.url.startsWith('/amt-storage/')) {
      const path = req.url.split('?', 1)[0];
      if (req.method === 'PUT') {
        const previous = req.url.includes('?append=') ? storage.get(path) : null;
        storage.set(path, previous ? Buffer.concat([previous, body]) : body);
      } else if (req.method === 'DELETE') storage.delete(path);
      else if (path === '/amt-storage/') return res.end(JSON.stringify([...storage.keys()]));
      else if (storage.has(path)) return res.end(storage.get(path));
      else res.statusCode = 404;
      return res.end();
    }
    let response = '<AMT_GeneralSettings><HostName>fake</HostName></AMT_GeneralSettings>';
    if (xml.includes('AMT_BootSettingData')) {
      if (bootSettingsUnavailable) return res.writeHead(403).end();
      const resource = resourceUri('AMT_BootSettingData');
      response = `<p:AMT_BootSettingData xmlns:p="${resource}"><p:InstanceID>Fake boot options</p:InstanceID><p:BIOSSetup>false</p:BIOSSetup><p:UseIDER>false</p:UseIDER></p:AMT_BootSettingData>`;
    } else if (xml.includes('IPS_OptInService')) {
      const service = resourceUri('IPS_OptInService');
      if (action === `${ns.transfer}/Get`) {
        response = `<p:IPS_OptInService xmlns:p="${service}"><p:OptInRequired>${Number(consent)}</p:OptInRequired><p:OptInState>1</p:OptInState></p:IPS_OptInService>`;
      } else {
        const method = action.split('/').pop();
        const result = method === 'SendOptInCode' && !xml.includes(`>${code}<`) ? 1 : 0;
        response = `<p:${method}_OUTPUT xmlns:p="${service}"><p:ReturnValue>${result}</p:ReturnValue></p:${method}_OUTPUT>`;
      }
    } else if (action?.endsWith('/RequestPowerStateChange')) {
      const resource = resourceUri('CIM_PowerManagementService');
      const result = xml.includes('>2</p:PowerState>') ? 0 : 4;
      response = `<p:RequestPowerStateChange_OUTPUT xmlns:p="${resource}"><p:ReturnValue>${result}</p:ReturnValue></p:RequestPowerStateChange_OUTPUT>`;
    } else if (echoSecret) {
      response = `<Probe>${[...secrets.password].map((byte) => `&#${byte.charCodeAt(0)};`).join('')}</Probe>`;
    } else if (action === `${ns.transfer}/Put`) {
      response = `<x:PutResponse xmlns:x="${ns.transfer}"/>`;
    }
    res.end(soapDocument('', response));
  });
  return { server, code, calls };
}

async function listening(server, options) {
  server.listen(options);
  await once(server, 'listening');
}

async function setup(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'amt-relay-'));
  const secret = credentials();
  const socketPath = join(base, 'redir.sock');
  const managementPath = join(base, 'wsman.sock');
  const records = [];
  const sessions = new Map();
  const connections = [];
  const authFailures = [];
  const clients = [];
  const endpoints = [];
  let service;
  let relay;
  let origin;
  let allowed = true;
  let auditWritable = true;
  let authGeneration = 1;
  t.after(async () => {
    for (const client of clients) client.terminate();
    await relay?.close();
    await Promise.all(endpoints.map((close) => close()));
    if (service?.listening) await new Promise((resolve) => service.close(resolve));
    await rm(base, { recursive: true, force: true });
  });
  const management = fakeManagement(secret, options);
  await listening(management.server, managementPath);
  endpoints.push(() => new Promise((resolve) => management.server.close(resolve)));
  if (options.stalled) {
    const connections = new Set();
    const server = net.createServer(socket => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
    });
    await listening(server, socketPath);
    endpoints.push(() => new Promise((resolve) => {
      for (const socket of connections) socket.destroy();
      server.close(resolve);
    }));
  } else {
    const fake = await startFakeRedirection({ ...secret, socketPath });
    endpoints.push(() => fake.close());
  }

  function login(role, name = role) {
    const token = randomBytes(24).toString('base64url');
    const session = { id: `session-${token}` };
    const user = { id: name, username: name, role };
    sessions.set(token, { session, user });
    return { cookie: `test-session=${token}`, session, user };
  }

  function context(req, res = null) {
    const binding = sessions.get(req.headers.cookie?.split('=')[1]);
    const url = new URL(req.url, origin);
    const ctx = { req, origin, ip: '127.0.0.1', method: req.method, path: url.pathname, query: url.searchParams,
      ...binding, send(status, item) { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(item)); },
      audit(type, summary, ok, details, device = null) {
        const record = { type, summary, ok, details, device, user: binding?.user.username ?? null };
        options.beforeAudit?.(record);
        records.push(record);
      },
    };
    if (req.headers.origin !== origin) {
      ctx.audit('denied', '', false, { error: 'csrf' });
      throw new ApiError(403, 'csrf', '请求来源无效。');
    }
    if (!ctx.user) {
      ctx.audit('denied', '', false, { error: 'unauthenticated' });
      throw new ApiError(401, 'unauthenticated', '请先登录。');
    }
    return ctx;
  }

  function validateSession(id) {
    const entry = [...sessions.values()].find((binding) => binding.session.id === id);
    if (!entry || Date.now() >= (entry.session.idleExpiresAt ?? Infinity)) return null;
    return entry;
  }

  const runtime = {
    config: { relay: options.relay ?? {} },
    active: createActiveRegistry(),
    audit: {
      assertWritable() { if (!auditWritable) throw new ApiError(503, 'internal', '操作记录暂时无法写入。'); },
      record(record) { records.push(record); },
    },
    upgradeContext: context,
    recordDenial(ctx, error, { device, upgrade } = {}) {
      records.push({ type: 'denied', ok: false, device, user: ctx?.user?.username ?? null,
        details: { error: error.code, route: upgrade ? 'WS /api/stream' : 'POST /api/stream-tickets' } });
    },
    identity: { validateSession, holdMedia: () => () => {} },
    devices: {
      destination(id, kind) {
        if (!['test-a', 'test-b'].includes(id)) throw new ApiError(404, 'not_found', '找不到设备。');
        if (!allowed) throw new ApiError(422, 'host_not_allowed', '设备地址不在白名单上。');
        return { id, name: '假 AMT', host: id === 'test-a' ? '192.0.2.1' : '192.0.2.2',
          port: kind === 'wsman' ? 16992 : 16994, tls: false, ...secret,
          socketPath: kind === 'wsman' ? managementPath : socketPath, revision: 'test-revision', authGeneration };
      },
      noteConnection(id, time) { connections.push({ id, time }); },
      rejectAuthentication(deviceId, revision, generation) { authFailures.push({ deviceId, revision, generation }); },
    },
  };
  relay = createRelay(runtime, options.transport);
  service = http.createServer(async (req, res) => {
    try {
      const ctx = context(req, res);
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      ctx.body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (!relay.handle(ctx)) res.writeHead(404).end();
    } catch (error) {
      res.writeHead(error.status ?? 500).end();
    }
  });
  service.on('upgrade', (req, socket, head) => {
    relay.upgrade(req, socket, head).catch(() => socket.destroy());
  });
  await listening(service, { port: 0, host: '127.0.0.1' });
  origin = `http://127.0.0.1:${service.address().port}`;

  function requestTicket(account, body, suffix = '') {
    return fetch(`${origin}/api/stream-tickets${suffix}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', origin, ...(account ? { cookie: account.cookie } : {}) },
      body: JSON.stringify(body),
    });
  }

  async function ticket(account, kind, deviceId = 'test-a') {
    const result = await requestTicket(account, { deviceId, kind });
    assert.equal(result.status, 200);
    return result.json();
  }

  function connect(account, path, options = {}) {
    const client = new WebSocket(`${origin.replace('http:', 'ws:')}${path}`, {
      origin, ...options, headers: account ? { cookie: account.cookie } : {},
    });
    clients.push(client);
    client.on('error', () => {});
    return client;
  }

  async function reject(account, path, status, options) {
    const client = connect(account, path, options);
    const [, reply] = await once(client, 'unexpected-response');
    assert.equal(reply.statusCode, status);
    const drained = once(reply, 'end');
    reply.resume();
    await drained;
    client.terminate();
  }

  async function open(account, kind, deviceId) {
    const issued = await ticket(account, kind, deviceId);
    const client = connect(account, `/api/stream?ticket=${issued.ticket}`);
    const inbox = on(client, 'message');
    await once(client, 'open');
    const untilClosed = once(client, 'close');
    // 超长消息会使 ws 触发 error，连接关闭仍可用 close 事件检查。
    void untilClosed.catch(() => {});
    return { client, inbox, untilClosed };
  }

  return { login, requestTicket, ticket, connect, reject, open, records, connections, authFailures, runtime, management, secret,
    advanceAuthenticationGeneration() { authGeneration++; },
    lockAudit() { auditWritable = false; },
    disallowTarget() { allowed = false; }, forgetLogin(account) {
      for (const [key, value] of sessions) if (value.session.id === account.session.id) sessions.delete(key);
    },
  };
}

async function receive(inbox, binary = false) {
  const read = await inbox.next();
  assert.equal(read.done, false);
  assert.equal(read.value[1], binary);
  return binary ? read.value[0] : JSON.parse(read.value[0].toString('utf8'));
}

function mediaFrame(code, length, seq = 0) {
  const packet = Buffer.alloc(length);
  packet[0] = code;
  packet.writeUInt32LE(seq, 4);
  return packet;
}

test('流票据绑定会话、来源、设备与类型，且只能使用一次', testOptions, async (t) => {
  const fixture = await setup(t);
  const operator = fixture.login('operator');
  const sameUser = fixture.login('operator');
  const viewer = fixture.login('viewer');
  const data = { deviceId: 'test-a', kind: 'terminal' };
  assert.equal((await fixture.requestTicket(null, data)).status, 401);
  assert.equal((await fixture.requestTicket(viewer, data)).status, 403);
  assert.equal((await fixture.requestTicket(operator, { ...data, kind: 'advanced' })).status, 403);
  assert.equal((await fixture.requestTicket(operator, { ...data, deviceId: 'missing' })).status, 404);
  assert.equal((await fixture.requestTicket(operator, { ...data, port: 1234 })).status, 422);
  assert.equal((await fixture.requestTicket(operator, data, '?host=127.0.0.1')).status, 422);
  const { ticket } = await fixture.ticket(operator, 'terminal');
  const path = `/api/stream?ticket=${ticket}`;
  await fixture.reject(null, path, 401);
  await fixture.reject(operator, path, 403, { origin: 'https://example.invalid' });
  await fixture.reject(sameUser, path, 401);
  await fixture.reject(operator, `${path}&host=127.0.0.1&port=1234`, 401);
  await fixture.reject(operator, '/webrelay.ashx?host=127.0.0.1&port=1234', 404);
  const stream = fixture.connect(operator, path);
  const inbox = on(stream, 'message');
  await once(stream, 'open');
  assert.deepEqual(await receive(inbox), { state: 'ready' });
  await fixture.reject(operator, path, 401);
  await inbox.return();
  assert.ok(fixture.records.some((record) => record.type === 'denied' && record.details.error === 'csrf'));
  assert.ok(!JSON.stringify(fixture.records).includes(ticket));
});

test('过期票据不可使用，每次升级都重新校验已登记目标', testOptions, async (t) => {
  const fixture = await setup(t, { relay: { ticketMs: 250 } });
  const operator = fixture.login('operator');
  const first = await fixture.ticket(operator, 'terminal');
  await delay(Math.max(0, Date.parse(first.expiresAt) - Date.now()) + 20);
  await fixture.reject(operator, `/api/stream?ticket=${first.ticket}`, 401);
  const next = await fixture.ticket(operator, 'terminal');
  fixture.disallowTarget();
  const second = fixture.connect(operator, `/api/stream?ticket=${next.ticket}`);
  const closed = once(second, 'close');
  await once(second, 'open');
  assert.equal((await closed)[0], 4401);
  assert.equal(fixture.runtime.active.list().length, 0);
});

test('认证后的串口流支持二进制回显、限额、强制断开和起止审计', testOptions, async (t) => {
  const fixture = await setup(t, { relay: { maxPerDevice: 1, maxPerUser: 1 } });
  const operator = fixture.login('operator');
  const other = fixture.login('operator', 'second');
  const raced = await fixture.ticket(other, 'desktop');
  const { client, inbox, untilClosed } = await fixture.open(operator, 'terminal');
  assert.deepEqual(await receive(inbox), { state: 'ready' });
  assert.match((await receive(inbox, true)).toString('utf8'), /Fake AMT serial console/);
  const input = Buffer.from([0x41, 0x0d, 0xff]);
  client.send(input);
  assert.deepEqual(await receive(inbox, true), input);
  const alreadyBusy = { deviceId: 'test-a', kind: 'desktop' };
  assert.equal((await fixture.requestTicket(other, alreadyBusy)).status, 409);
  assert.equal((await fixture.requestTicket(operator, { deviceId: 'test-b', kind: 'terminal' })).status, 409);
  const joining = fixture.connect(other, `/api/stream?ticket=${raced.ticket}`);
  const rejected = once(joining, 'close');
  await once(joining, 'open');
  assert.equal((await rejected)[0], 4409);
  const [active] = fixture.runtime.active.list();
  assert.equal(active.kind, 'terminal');
  assert.equal(active.user, operator.user.username);
  fixture.runtime.active.kick(active.id, 'kicked', { user: 'admin', ip: '127.0.0.1' });
  assert.equal((await untilClosed)[0], 4423);
  assert.deepEqual(fixture.runtime.active.list(), []);
  const end = fixture.records.find((record) => record.type === 'session.end');
  assert.equal(end.details.bytesOut, input.length);
  assert.ok(end.details.bytesIn > input.length);
  assert.equal(end.details.closedBy, 'admin');
  assert.equal(fixture.records.filter((record) => record.type === 'session.start').length, 1);
  assert.equal(fixture.connections[0].id, 'test-a');
  assert.ok(!JSON.stringify(fixture.records).includes(fixture.secret.password));
  await inbox.return();
});

test('AMT 拒绝鉴权时保留实际发出的请求所用凭据代次', testOptions, async (t) => {
  let finish;
  let signalStarted;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const fixture = await setup(t, { transport: { async requestWsman({ resolveTarget }) {
    resolveTarget();
    await new Promise((resolve) => {
      finish = resolve;
      signalStarted();
    });
    throw new AmtError('amt_auth_failed');
  } } });
  const admin = fixture.login('admin');
  const { client, inbox, untilClosed } = await fixture.open(admin, 'advanced');
  client.send(JSON.stringify({ body: soapRequest('AMT_GeneralSettings') }));
  await started;
  fixture.advanceAuthenticationGeneration();
  finish();
  assert.equal((await untilClosed)[0], 4403);
  assert.deepEqual(fixture.authFailures, [{ deviceId: 'test-a', revision: 'test-revision', generation: 1 }]);
  await inbox.return();
});

test('会话到期在截止时刻结束，而不等待下一次流巡检', testOptions, async (t) => {
  const fixture = await setup(t);
  const operator = fixture.login('operator');
  const { client, inbox, untilClosed } = await fixture.open(operator, 'terminal');
  assert.deepEqual(await receive(inbox), { state: 'ready' });
  await receive(inbox, true);
  const expiration = Date.now() + 150;
  operator.session.idleExpiresAt = expiration;
  client.send(Buffer.from('x'));
  assert.equal((await receive(inbox, true)).toString(), 'x');
  assert.equal((await untilClosed)[0], 4401);
  assert.ok(Date.now() >= expiration && Date.now() < expiration + 600);
  const ended = fixture.records.find((entry) => entry.type === 'session.end');
  assert.equal(ended.ok, true);
  assert.equal(ended.details.cause, 'session_expired');
  await inbox.return();
});

test('桌面同意握手完成后只收发 RFB，注销会立即撤销镜像连接', testOptions, async (t) => {
  const fixture = await setup(t, { consent: true });
  const operator = fixture.login('operator');
  const desktop = await fixture.open(operator, 'desktop');
  assert.deepEqual(await receive(desktop.inbox), { state: 'consent' });
  desktop.client.send(JSON.stringify({ consentCode: fixture.management.code }));
  assert.deepEqual(await receive(desktop.inbox), { state: 'ready' });
  assert.equal((await receive(desktop.inbox, true)).toString('ascii'), 'RFB 004.000\n');
  desktop.client.send(Buffer.from('RFB 003.008\n'));
  assert.deepEqual(await receive(desktop.inbox, true), Buffer.from([1, 1]));
  desktop.client.send(mediaFrame(0x40, 18));
  assert.equal((await desktop.untilClosed)[0], 4401);
  await desktop.inbox.return();

  const media = await fixture.open(operator, 'media');
  assert.deepEqual(await receive(media.inbox), { state: 'ready' });
  media.client.send(mediaFrame(0x40, 18));
  assert.equal((await receive(media.inbox, true))[0], 0x41);
  fixture.forgetLogin(operator);
  fixture.runtime.active.revokeSession(operator.session.id);
  assert.equal((await media.untilClosed)[0], 4401);
  assert.deepEqual(fixture.runtime.active.list(), []);
  await media.inbox.return();
});

test('撤销等待同意的连接时，服务端向同一设备取消待确认状态', testOptions, async (t) => {
  const fixture = await setup(t, { consent: true });
  const operator = fixture.login('operator');
  const desktop = await fixture.open(operator, 'desktop');
  assert.deepEqual(await receive(desktop.inbox), { state: 'consent' });
  const incorrect = String((Number(fixture.management.code) + 1) % 1_000_000).padStart(6, '0');
  desktop.client.send(JSON.stringify({ consentCode: incorrect }));
  assert.equal((await receive(desktop.inbox)).state, 'consent');
  const [active] = fixture.runtime.active.list();
  fixture.runtime.active.kick(active.id);
  assert.equal((await desktop.untilClosed)[0], 4423);
  const action = `${resourceUri('IPS_OptInService')}/CancelOptIn`;
  for (let attempt = 0; attempt < 50 && !fixture.management.calls.some(call => call.action === action); attempt++) {
    await delay(10);
  }
  assert.ok(fixture.management.calls.some(call => call.action === action));
  assert.ok(!JSON.stringify(fixture.records).includes(incorrect));
  await desktop.inbox.return();
});

test('上游握手无进展会超时并释放会话配额', testOptions, async (t) => {
  const fixture = await setup(t, { stalled: true, relay: { connectTimeoutMs: 150 } });
  const operator = fixture.login('operator');
  const { inbox, untilClosed } = await fixture.open(operator, 'terminal');
  assert.equal((await untilClosed)[0], 4408);
  assert.equal(fixture.runtime.active.list().length, 0);
  await inbox.return();
});

test('超长 WS 消息被拒绝且不会转给设备', testOptions, async (t) => {
  const fixture = await setup(t, { relay: { maxPayload: 1024 } });
  const operator = fixture.login('operator');
  const { client, inbox, untilClosed } = await fixture.open(operator, 'terminal');
  assert.deepEqual(await receive(inbox), { state: 'ready' });
  client.send(Buffer.alloc(1025));
  assert.equal((await untilClosed)[0], 1009);
  const record = fixture.records.find((item) => item.type === 'session.end');
  assert.equal(record.details.bytesOut, 0);
  await inbox.return();
});

test('审计失去写入能力时关闭存量流，停止发送控制命令', testOptions, async (t) => {
  const fixture = await setup(t);
  const admin = fixture.login('admin');
  const { client, inbox, untilClosed } = await fixture.open(admin, 'advanced');
  fixture.lockAudit();
  client.send(JSON.stringify({ body: soapRequest('AMT_GeneralSettings') }));
  assert.equal((await untilClosed)[0], 1011);
  assert.equal(fixture.management.calls.length, 0);
  assert.deepEqual(fixture.runtime.active.list(), []);
  await inbox.return();
});

test('高级写操作的意图未能落盘时，WS-Man 和存储写调用都不会发出', testOptions, async (t) => {
  const fixture = await setup(t, {
    beforeAudit(record) {
      if (record.type === 'advanced.op' && record.details.phase === 'requested') {
        throw new ApiError(503, 'internal', '操作记录暂时无法写入。');
      }
    },
  });
  const admin = fixture.login('admin');
  const general = resourceUri('AMT_GeneralSettings');
  const write = soapRequest('AMT_GeneralSettings', `${ns.transfer}/Put`,
    `<p:AMT_GeneralSettings xmlns:p="${general}"><p:HostName>fixture</p:HostName></p:AMT_GeneralSettings>`);
  for (const message of [
    { body: write },
    { storage: { operation: 'write', segments: ['vendor', 'app', 'note.txt'], data: 'dGVzdA==' } },
  ]) {
    const { client, inbox, untilClosed } = await fixture.open(admin, 'advanced');
    client.send(JSON.stringify(message));
    assert.equal((await untilClosed)[0], 1011);
    await inbox.return();
  }
  assert.equal(fixture.management.calls.length, 0);
  assert.equal(fixture.records.filter(record => record.type === 'advanced.op').length, 0);
});

function advancedResults(records) {
  const operations = records.filter(record => record.type === 'advanced.op');
  assert.equal(operations.length % 2, 0);
  const results = [];
  const ids = new Set();
  for (let index = 0; index < operations.length; index += 2) {
    const [intent, result] = operations.slice(index, index + 2);
    const { operationId, phase, ...details } = result.details;
    assert.equal(intent.details.phase, 'requested');
    assert.equal(phase, 'result');
    assert.match(operationId, /^[a-f0-9-]{36}$/);
    assert.equal(intent.details.operationId, operationId);
    assert.equal(intent.details.object, details.object);
    assert.equal(intent.details.method, details.method);
    assert.equal(ids.has(operationId), false);
    ids.add(operationId);
    results.push({ ...details, ok: result.ok });
  }
  return results;
}

test('高级连接只转发获准的 WS-Man 与固定存储操作，并屏蔽设备密码', testOptions, async (t) => {
  const fixture = await setup(t, { echoSecret: true });
  const admin = fixture.login('admin');
  const { client, inbox } = await fixture.open(admin, 'advanced');
  const ask = async (body) => {
    client.send(JSON.stringify(body));
    return receive(inbox);
  };
  const resource = resourceUri('AMT_SetupAndConfigurationService');
  const destructive = soapRequest('AMT_SetupAndConfigurationService', `${resource}/Unprovision`, `<p:Unprovision_INPUT xmlns:p="${resource}"/>`);
  assert.deepEqual(await ask({ body: destructive }), { status: 403, body: '' });
  assert.equal(fixture.management.calls.length, 0);
  const safe = soapRequest('AMT_GeneralSettings');
  assert.deepEqual(await ask({ body: safe }), { status: 502, body: '' });
  assert.deepEqual(fixture.management.calls[0], { method: 'POST', path: '/wsman', action: `${ns.transfer}/Get` });

  const segments = ['vendor', 'app', 'file.bin'];
  const data = Buffer.from([0x01, 0x00, 0xff]);
  for (const append of [false, true]) {
    assert.deepEqual(await ask({ storage: { operation: 'write', segments, append, data: data.toString('base64') } }), { status: 200, body: '' });
  }
  const read = await ask({ storage: { operation: 'read', segments } });
  assert.deepEqual(read, { status: 200, body: Buffer.concat([data, data]).toString('base64') });
  assert.deepEqual(await ask({ storage: { operation: 'delete', segments: ['index.htm'] } }), { status: 400, body: '' });
  assert.equal(fixture.management.calls.length, 4);
  assert.ok(fixture.records.some((record) => record.type === 'denied' && record.details.error === 'destructive_operation'));
  assert.deepEqual(advancedResults(fixture.records), [
    { object: 'AMT_Storage', method: 'Write', status: 200, outcome: 'succeeded', ok: true },
    { object: 'AMT_Storage', method: 'Write', status: 200, outcome: 'succeeded', ok: true },
  ]);
  assert.ok(!JSON.stringify(fixture.records).includes(fixture.secret.password));
  await inbox.return();
});

test('高级开机在启动设置不可读时停止派发并保持连接', testOptions, async (t) => {
  const fixture = await setup(t, { bootSettingsUnavailable: true });
  const { client, inbox } = await fixture.open(fixture.login('admin'), 'advanced');
  const resource = resourceUri('CIM_PowerManagementService');
  const method = `${resource}/RequestPowerStateChange`;
  const body = soapRequest('CIM_PowerManagementService', method,
    `<p:RequestPowerStateChange_INPUT xmlns:p="${resource}"><p:PowerState>2</p:PowerState></p:RequestPowerStateChange_INPUT>`);
  client.send(JSON.stringify({ body }));
  assert.deepEqual(await receive(inbox), { status: 409, body: '' });
  assert.equal(fixture.management.calls.some(({ action }) => action === method), false);
  assert.equal(fixture.records.some(({ type }) => type === 'advanced.op'), false);
  client.send(JSON.stringify({ body: soapRequest('AMT_GeneralSettings') }));
  assert.equal((await receive(inbox)).status, 200);
  await inbox.return();
});

test('验收 25 · 高级写操作按对象、方法和结果记账，单条超时后通道仍可工作', testOptions, async (t) => {
  let timeout = true;
  const fixture = await setup(t, { transport: { requestWsman(options) {
    if (timeout) {
      timeout = false;
      throw new AmtTimeoutError();
    }
    return requestWsman(options);
  } } });
  const admin = fixture.login('admin');
  const { client, inbox } = await fixture.open(admin, 'advanced');
  const ask = async (body) => {
    client.send(JSON.stringify({ body }));
    return receive(inbox);
  };
  const general = resourceUri('AMT_GeneralSettings');
  const marker = randomBytes(16).toString('hex');
  const setGeneral = soapRequest('AMT_GeneralSettings', `${ns.transfer}/Put`,
    `<p:AMT_GeneralSettings xmlns:p="${general}"><p:HostName>${marker}</p:HostName></p:AMT_GeneralSettings>`);
  assert.deepEqual(await ask(setGeneral), { status: 504, body: '' });
  assert.equal(client.readyState, WebSocket.OPEN);
  assert.equal((await ask(setGeneral)).status, 200);

  const power = resourceUri('CIM_PowerManagementService');
  for (const action of [2, 8]) {
    const change = soapRequest('CIM_PowerManagementService', `${power}/RequestPowerStateChange`,
      `<p:RequestPowerStateChange_INPUT xmlns:p="${power}"><p:PowerState>${action}</p:PowerState></p:RequestPowerStateChange_INPUT>`);
    assert.equal((await ask(change)).status, 200);
  }
  assert.equal((await ask(soapRequest('AMT_GeneralSettings'))).status, 200);
  const operations = fixture.records.filter((record) => record.type === 'advanced.op');
  assert.deepEqual(advancedResults(operations), [
    { object: 'AMT_GeneralSettings', method: 'Put', status: 504, outcome: 'unknown', ok: false },
    { object: 'AMT_GeneralSettings', method: 'Put', status: 200, outcome: 'succeeded', ok: true },
    { object: 'CIM_PowerManagementService', method: 'RequestPowerStateChange', status: 200, outcome: 'succeeded', ok: true },
    { object: 'CIM_PowerManagementService', method: 'RequestPowerStateChange', status: 200, outcome: 'failed', ok: false },
  ]);
  assert.ok(operations.every((record) => record.user === admin.user.username && record.device.id === 'test-a'));
  assert.ok(!JSON.stringify(operations).includes(marker));
  await inbox.return();
});
