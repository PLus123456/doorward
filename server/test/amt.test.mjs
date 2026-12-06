import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startFakeAmt } from '../../tools/fake-amt.mjs';
import { AmtClient, availablePowerActions, invokeConsent, readConsent } from '../amt/client.mjs';
import { digestAuthorization, parseDigest } from '../amt/digest.mjs';
import { field, parseSoap, Wsman } from '../amt/soap.mjs';
import { AmtTimeoutError, requestAmtStorage, requestWsman } from '../amt/transport.mjs';

async function localPath(t) {
  const directory = await mkdtemp('/tmp/amt-test-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'amt.sock');
}

function credentials() {
  return { username: `fake-${randomBytes(4).toString('hex')}`, password: randomBytes(24).toString('hex') };
}

async function fixture(t, options = {}) {
  const socketPath = await localPath(t);
  const target = { socketPath, ...credentials() };
  const fake = await startFakeAmt({ ...target, ...options });
  t.after(fake.close);
  const ref = { id: 'local-device', revision: 4 };
  let resolutions = 0;
  const client = new AmtClient({ resolveTarget: (device, purpose) => {
    assert.equal(device, ref);
    assert.equal(purpose, 'wsman');
    resolutions++;
    return target;
  } });
  return { client, ref, target, resolutionCount: () => resolutions };
}

test('WS-Man reads typed inventory, state, overview and both firmware logs', async (t) => {
  const { client, ref } = await fixture(t);
  const status = await client.probe(ref);
  assert.equal(status.reachable, true);
  assert.equal(status.powerState, 'on');
  assert.equal(status.amtVersion, '12.0.94');
  assert.equal(status.overviewError, null);
  assert.equal(status.overview.hostname, 'demo-workstation');
  assert.equal(status.overview.model, 'AMT 演示工作站');
  assert.equal(status.overview.controlMode, 'admin');
  assert.equal(status.overview.consent, 'none');
  assert.match(status.overview.amtTime, /Z$/);
  assert.deepEqual(status.overview.features, { desktop: true, terminal: true, media: true });
  assert.deepEqual(status.overview.network.map(({ kind, ip, linkUp }) => [kind, ip, linkUp]), [
    ['wired', '192.0.2.20', true], ['wireless', null, false],
  ]);

  const hw = await client.hardware(ref);
  assert.equal(hw.platform.find(({ label }) => label === '型号').value, status.overview.model);
  assert.equal(hw.bios.find(({ label }) => label === '发布日期').value, '2025-01-13');
  assert.ok(hw.baseboard.length && hw.processors.length === 1 && hw.storage.length === 1);
  assert.deepEqual(hw.memory.map((item) => item.find(({ label }) => label === '容量').value), ['8192 MiB', '8192 MiB']);
  const events = await client.events(ref);
  assert.deepEqual(events.map(({ severity }) => severity), ['info', 'info', 'warning']);
  assert.equal(events[0].description, '开始引导操作系统');
  assert.ok(events[0].time > events[1].time);
  const audit = await client.audit(ref);
  assert.deepEqual(audit.map(({ event, address }) => [event, address]), [['硬重启', '192.0.2.40'], ['开机', null]]);
  assert.ok(audit[0].time > audit[1].time);
});

test('only advertised state transitions and enabled boot options are listed', async (t) => {
  const { client, ref } = await fixture(t, { initialPowerState: 'off', powerDelayMs: 900 });
  const before = await client.probe(ref);
  assert.deepEqual(availablePowerActions(before.powerState, before.powerCapabilities), ['on', 'on-bios']);
  await client.power(ref, 'on-bios');
  assert.equal((await client.probe(ref, { powerOnly: true })).powerState, 'off');
  let after;
  for (let attempt = 0; attempt < 25; attempt++) {
    after = await client.probe(ref);
    if (after.powerState === 'on') break;
    await delay(50);
  }
  assert.equal(after.powerState, 'on');
  assert.deepEqual(availablePowerActions(after.powerState, after.powerCapabilities), [
    'off-soft', 'off-hard', 'reset', 'cycle', 'sleep', 'hibernate', 'reset-bios', 'reset-pxe',
  ]);
  assert.deepEqual(availablePowerActions(after.powerState, after.powerCapabilities, { mediaAvailable: true }).slice(-2), ['reset-ider-cd', 'reset-ider-floppy']);
  await assert.rejects(client.power(ref, 'on'), { code: 'not_available' });
  await assert.rejects(client.power(ref, 'unprovision'), { code: 'not_available' });
});

test('basic and one-time power commands are accepted by the fake firmware', async (t) => {
  const { client, ref } = await fixture(t, { offSoftStaysOn: true });
  for (const action of ['reset-bios', 'reset-pxe', 'reset-ider-cd', 'reset-ider-floppy', 'reset', 'cycle', 'off-soft']) {
    await client.power(ref, action);
    assert.equal((await client.probe(ref, { powerOnly: true })).powerState, 'on');
  }
  for (const [action, state] of [['sleep', 'sleep'], ['on', 'on'], ['hibernate', 'hibernate'], ['on', 'on'], ['off-hard', 'off']]) {
    await client.power(ref, action);
    assert.equal((await client.probe(ref, { powerOnly: true })).powerState, state);
  }
});

test('missing optional WS-Man classes keep overview fields unknown', async (t) => {
  const { client, ref, target } = await fixture(t, { omitClasses: ['CIM_Chassis', 'IPS_OptInService', 'IPS_HostBasedSetupService'] });
  const status = await client.probe(ref);
  assert.equal(status.overview.model, null);
  assert.equal(status.overview.consent, 'unknown');
  assert.equal(status.overview.controlMode, 'admin');
  assert.deepEqual(await readConsent({ resolveTarget: () => target }), { required: 'unknown', state: null });
});

test('older firmware can enumerate the power association through its base class', async (t) => {
  const { client, ref, resolutionCount } = await fixture(t, { initialPowerState: 'sleep', omitClasses: ['CIM_AssociatedPowerManagementService'] });
  const polled = await client.probe(ref, { powerOnly: true });
  assert.equal(polled.powerState, 'unknown');
  assert.equal(polled.powerCapabilities.requestedStates, undefined);
  assert.equal(resolutionCount(), 2); // 一次 WS-Man 读取含 HTTP Digest 质询。
  const status = await client.probe(ref);
  assert.equal(status.powerState, 'sleep');
  assert.deepEqual(availablePowerActions(status.powerState, status.powerCapabilities), ['on', 'cycle']);
});

test('background probes do at most two power reads and skip the overview', async (t) => {
  const { client, ref, resolutionCount } = await fixture(t);
  const result = await client.probe(ref, { powerOnly: true });
  assert.equal(result.powerState, 'on');
  assert.equal(result.amtVersion, '12.0.94');
  assert.equal(result.overview, undefined);
  assert.equal(resolutionCount(), 4); // 当前电源状态及操作系统待机状态，各做一次质询。
});

test('a rejected power command clears the staged one-time boot settings', async (t) => {
  const { client, ref, target } = await fixture(t, { initialPowerState: 'off' });
  await assert.rejects(client.power(ref, 'reset-bios'), { code: 'not_available' });
  const settings = await new Wsman({ resolveTarget: () => target }).get('AMT_BootSettingData');
  assert.equal(field(settings, 'BIOSSetup'), 'false');
  assert.equal((await client.probe(ref, { powerOnly: true })).powerState, 'off');
});

test('consent requires the matching six-digit code from the simulated device', async (t) => {
  const first = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const other = String((Number(first) + 1) % 1_000_000).padStart(6, '0');
  const { client, ref, target } = await fixture(t, { consentRequired: 'all', consentCode: first });
  const resolveTarget = () => target;
  const before = await client.probe(ref);
  assert.equal(availablePowerActions(before.powerState, before.powerCapabilities).includes('reset-bios'), false);
  assert.equal(await invokeConsent({ resolveTarget, action: 'start' }), 0);
  assert.deepEqual(await readConsent({ resolveTarget }), { required: 'all', state: 2 });
  await assert.rejects(invokeConsent({ resolveTarget, action: 'submit', code: Number(first) }), { code: 'not_available' });
  assert.equal(await invokeConsent({ resolveTarget, action: 'submit', code: other }), 1);
  assert.equal(await invokeConsent({ resolveTarget, action: 'submit', code: first }), 0);
  const after = await client.probe(ref);
  assert.equal(availablePowerActions(after.powerState, after.powerCapabilities).includes('reset-bios'), true);
  assert.equal(await invokeConsent({ resolveTarget, action: 'cancel' }), 0);
});

test('Digest prefers integrity protection and hashes the exact UTF-8 bytes', () => {
  const target = credentials();
  const body = Buffer.from('AMT 演示工作站');
  const realm = 'demo, restricted realm';
  const nonce = randomBytes(12).toString('hex');
  const auth = parseDigest(digestAuthorization(['Basic realm="other"', `Digest realm="${realm}", nonce="${nonce}", qop="auth,auth-int"`], target, 'POST', '/wsman', body));
  const md5 = (input) => createHash('md5').update(input).digest('hex');
  const expected = md5([
    md5([target.username, realm, target.password].join(':')), nonce, auth.nc, auth.cnonce, 'auth-int', md5(`POST:/wsman:${md5(body)}`),
  ].join(':'));
  assert.equal(auth.qop, 'auth-int');
  assert.equal(auth.response, expected);
});

test('transport rejects an authentication failure and rechecks target before answering Digest', async (t) => {
  const { target } = await fixture(t);
  const password = credentials().password;
  await assert.rejects(requestWsman({ resolveTarget: () => ({ ...target, password }), body: '' }), { code: 'amt_auth_failed' });
  let checked = 0;
  await assert.rejects(requestWsman({ resolveTarget: () => {
    checked++;
    return checked === 1 ? target : { ...target, password };
  }, body: '' }), { code: 'device_unreachable' });
  assert.equal(checked, 2);
  await assert.rejects(requestWsman({ resolveTarget: () => ({ ...target, socketPath: undefined, host: 'localhost', port: 16992 }), body: '' }),
    { code: 'device_unreachable' });
});

test('transport cancels a stalled reply and bounds the returned body', async (t) => {
  const socketPath = await localPath(t);
  const target = { socketPath, ...credentials() };
  let mode = 'stall';
  const server = http.createServer((request, response) => {
    request.resume();
    if (mode === 'long') response.end(Buffer.alloc(2 * 1024 * 1024 + 1));
  });
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const timeouts = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (milliseconds) => {
    timeouts.push(milliseconds);
    return realTimeout(timeouts.length === 1 ? 25 : milliseconds);
  });
  await assert.rejects(requestWsman({ resolveTarget: () => target, body: '' }), AmtTimeoutError);
  const abort = new AbortController();
  const pending = requestWsman({ resolveTarget: () => target, body: '', timeoutMs: 25, signal: abort.signal });
  await delay(15);
  abort.abort();
  await assert.rejects(pending, (error) => error.code === 'device_unreachable' && !(error instanceof AmtTimeoutError));
  mode = 'long';
  await assert.rejects(requestWsman({ resolveTarget: () => target, body: '', timeoutMs: 300 }), { code: 'amt_error' });
  assert.deepEqual(timeouts, [15_000, 15_000, 15_000]);
  await assert.rejects(requestWsman({ resolveTarget: () => assert.fail('cancelled before resolution'), body: '', signal: abort.signal }),
    { code: 'device_unreachable' });
});

test('XML accepts SOAP namespaces and rejects document types and unrelated XML', () => {
  const doc = '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body/></s:Envelope>';
  assert.equal(parseSoap(doc).body.name, 'Body');
  assert.throws(() => parseSoap(`<!DOCTYPE Envelope>${doc}`), { code: 'amt_error' });
  assert.throws(() => parseSoap('<Envelope><Body/></Envelope>'), { code: 'amt_error' });
});

test('Digest storage transport limits the local storage API paths and methods', async (t) => {
  const { target } = await fixture(t);
  const resolveTarget = () => target;
  const item = '/amt-storage/demo/sample/chunk.bin';
  assert.equal((await requestAmtStorage({ resolveTarget, method: 'PUT', path: item, body: Buffer.from('abc') })).status, 200);
  assert.equal((await requestAmtStorage({ resolveTarget, method: 'PUT', path: `${item}?append=`, body: Buffer.from('def') })).status, 200);
  assert.equal((await requestAmtStorage({ resolveTarget, method: 'GET', path: item })).body.toString(), 'abcdef');
  assert.equal((await requestAmtStorage({ resolveTarget, method: 'DELETE', path: item })).status, 200);
  await assert.rejects(requestAmtStorage({ resolveTarget, method: 'GET', path: '/wsman' }), { code: 'amt_error' });
  await assert.rejects(requestAmtStorage({ resolveTarget, method: 'GET', path: `${item}?append=` }), { code: 'amt_error' });
  await assert.rejects(requestAmtStorage({ resolveTarget, method: 'GET', path: `${item}\n` }), { code: 'amt_error' });
  await assert.rejects(requestAmtStorage({ resolveTarget, method: 'PUT', path: item, body: Buffer.alloc(7001) }), { code: 'amt_error' });
});
