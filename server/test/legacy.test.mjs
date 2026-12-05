import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { buildLegacy } from '../../tools/build-legacy.mjs';
import { selectFeatures } from '../../tools/legacy/compiler.mjs';
import { dispatchLegacyAction } from '../../tools/legacy/events.mjs';
import { createLegacyComm, legacyFrame, parseStorageListing } from '../../tools/legacy/transport.mjs';
import { LEGACY_PANELS, parseLegacyRequest } from '../legacy-request.mjs';

test('构建器按功能配对交叉标记，处理否定与缺损标记', () => {
  const source = [
    'a', '<!-- ###BEGIN###{Network} -->', 'b', '// ###BEGIN###{!Script}', 'c',
    '<!-- ###END###{Network} -->', 'd', '// ###END###{!Script}', 'e',
  ].join('\n');
  assert.equal(selectFeatures(source, new Set(['Network'])), 'a\nb\nc\nd\ne');
  assert.equal(selectFeatures(source, new Set(['Script'])), 'a\ne');
  assert.throws(() => selectFeatures('// ###BEGIN###{Network}', new Set()), /结束标记/);
  assert.throws(() => selectFeatures('// ###END###{Network}', new Set()), /开始标记/);
});

test('高级构建产物只包含高级面板及站内资源，主题可选', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'amt-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'dist');
  const themePath = join(dir, 'theme.css');
  await buildLegacy({ output, themePath });

  const readIndex = () => readFile(join(output, 'index.html'), 'utf8');
  const assetsDirectory = (index) => join(output, 'assets', /legacy assets: ([0-9a-f]{64}) /.exec(index)[1]);
  const index = await readIndex();
  const firstAssets = assetsDirectory(index);
  const readAsset = (name, directory = firstAssets) => readFile(join(directory, name), 'utf8');
  const pageScript = await readAsset('legacy-console.js');
  const assets = await readdir(firstAssets, { recursive: true });
  assert.deepEqual(
    [...index.matchAll(/<div id="p(\d+)"/g)].map((match) => Number(match[1])).sort((a, b) => a - b),
    LEGACY_PANELS,
  );
  assert.doesNotMatch(index, /<script(?:\s+type="text\/javascript")?>|\son\w+\s*=|<iframe|###BEGIN###/i);
  assert.doesNotMatch(index + pageScript, /webrelay\.ashx|Secure Erase|Remote Platform Erase|require\('nw\.gui'\)|amt-scanner|localStorage|window\.open\(/);
  assert.doesNotMatch(pageScript, /console\.log\('(?:wifiepsettinginput|netAuthProfile|netAuthSettings)/);
  const amtScript = await readAsset('amt-0.2.0.js');
  assert.doesNotMatch(amtScript, /obj\.AMT_SetupAndConfigurationService_(Partial)?Unprovision =|console\.log\(JSON\.stringify|new Function\s*\(/);
  assert.doesNotMatch(await readAsset('amt-script-0.2.0.js'), /console\.log\((?:argsval|obj\.toString)/);
  const wsman = await readAsset('amt-wsman-0.2.0.js');
  assert.doesNotMatch(wsman, /console\.log\([^\n]*(?:xml|body)|new Function\s*\(/);
  const parseWsman = runInNewContext(wsman + '\nWsmanStackCreateService().ParseWsman;', { CreateWsmanComm: () => ({}) });
  const ns = 'http://www.w3.org/2003/05/soap-envelope';
  const child = (localName, children = [], textContent = '', attributes = []) => ({ localName, children, textContent, attributes, namespaceURI: ns, childElementCount: children.length });
  const wifi = child('CIM_WiFiEndpointSettings', [
    child('SSID', [], '演示网络'), child('PSKPassPhrase', [], 'opaque'), child('PACPassword', [], 'opaque'),
  ], '', [{ namespaceURI: 'http://www.w3.org/2000/xmlns/', name: 'xmlns:r', value: 'urn:demo' }]);
  const reply = parseWsman({ childNodes: [], documentElement: child('Envelope', [
    child('Header'), child('Body', [child('PullResponse', [child('Items', [wifi])])]),
  ]) });
  assert.equal(reply.Body.Items.CIM_WiFiEndpointSettings.SSID, '演示网络');
  assert.equal(reply.Body.Items.CIM_WiFiEndpointSettings.PSKPassPhrase, undefined);
  assert.equal(reply.Body.Items.CIM_WiFiEndpointSettings.PACPassword, undefined);
  assert.ok(assets.includes('LICENSE'));
  assert.ok(assets.includes('scriptblocks.txt'));
  assert.ok(assets.includes('legacy-events.mjs'));
  assert.doesNotMatch(index, /legacy-theme\.css/);
  const { validateLegacyRequest } = await import(pathToFileURL(join(firstAssets, 'legacy-parameters.mjs')));
  const query = new URLSearchParams('device=fake-amt&panel=8&embed=1');
  assert.deepEqual(validateLegacyRequest(query), { fields: {}, value: parseLegacyRequest(query) });

  await writeFile(themePath, '#id_mainarea { color: navy; }\n');
  await buildLegacy({ output, themePath });
  const themedIndex = await readIndex();
  assert.match(themedIndex, /href="assets\/[0-9a-f]{64}\/legacy-theme\.css"/);
  assert.equal(await readAsset('legacy-theme.css', assetsDirectory(themedIndex)), '#id_mainarea { color: navy; }\n');
  assert.equal(await readAsset('legacy-console.js'), pageScript);
  await rm(themePath);
  await Promise.all([buildLegacy({ output, themePath }), buildLegacy({ output, themePath })]);
  let current = await readIndex();
  assert.equal(assetsDirectory(current), firstAssets);
  await assert.rejects(readAsset('legacy-theme.css'), { code: 'ENOENT' });
  assert.equal((await readdir(join(output, 'assets'))).length, 2);

  await writeFile(themePath, '#id_mainarea { color: green; }\n');
  await buildLegacy({ output, themePath });
  current = await readIndex();
  assert.equal(await readAsset('legacy-theme.css', assetsDirectory(current)), '#id_mainarea { color: green; }\n');
  assert.equal(await readAsset('legacy-console.js'), pageScript);
  await assert.rejects(readAsset('legacy-theme.css', assetsDirectory(themedIndex)), { code: 'ENOENT' });
  assert.equal((await readdir(join(output, 'assets'))).length, 2);

  await writeFile(join(dir, 'other.txt'), '需要保留\n');
  await assert.rejects(buildLegacy({ output: dir, themePath }), /并非高级控制台/);
  assert.equal(await readFile(join(dir, 'other.txt'), 'utf8'), '需要保留\n');
  assert.equal(await readIndex(), current);

  const flatOutput = join(dir, 'prior');
  await mkdir(flatOutput);
  const flatIndex = '<!DOCTYPE html>\n<script src="legacy-console.js"></script>\n';
  await writeFile(join(flatOutput, 'index.html'), flatIndex);
  await writeFile(join(flatOutput, 'legacy-console.js'), pageScript);
  await buildLegacy({ output: flatOutput, themePath });
  assert.doesNotMatch(await readFile(join(flatOutput, 'index.html'), 'utf8'), /src="legacy-console\.js"/);
  assert.equal(await readFile(join(flatOutput, 'legacy-console.js'), 'utf8'), pageScript);
  await buildLegacy({ output: flatOutput, themePath });
  await assert.rejects(readFile(join(flatOutput, 'legacy-console.js')), { code: 'ENOENT' });
});

test('高级参数要求已登记设备格式和固定面板，拒绝旧地址参数', () => {
  assert.deepEqual(parseLegacyRequest(new URLSearchParams()), { deviceId: null, panel: null, embed: false });
  assert.deepEqual(parseLegacyRequest(new URLSearchParams('device=fake-amt&embed=0')), {
    deviceId: 'fake-amt', panel: null, embed: false,
  });
  for (const panel of LEGACY_PANELS) {
    assert.deepEqual(parseLegacyRequest(new URLSearchParams(`device=fake-amt&panel=${panel}&embed=1`)), {
      deviceId: 'fake-amt', panel, embed: true,
    });
  }
  for (const invalid of [
    'device=fake-amt&device=other', 'device=fake-amt&panel=01', 'device=fake-amt&panel=14',
    'device=fake-amt&panel=8&embed=2', 'embed=1', 'panel=8', 'device=fake-amt&embed=1',
    'device=a%2Fb', 'device=fake-amt&panel=8&host=example.invalid&port=16992',
  ]) {
    assert.throws(() => parseLegacyRequest(new URLSearchParams(invalid)), { status: 422, code: 'validation' });
  }
});

test('外置事件绑定只解析已登记的界面动作和参数', () => {
  const event = { type: 'click' };
  const element = {};
  const calls = [];
  const target = {
    showIPv6AddrDlg: (...args) => calls.push(args),
    script_fondrop: (...args) => calls.push(args),
    PullUserInfo: () => calls.push(['users']),
    refreshButtons: (...args) => calls.push(args),
    other: () => assert.fail('Unexpected action'),
  };
  dispatchLegacyAction('showIPv6AddrDlg(1,"2001:db8::1, 64")', event, element, target);
  dispatchLegacyAction('script_fondrop(event,this)', event, element, target);
  dispatchLegacyAction('refreshButtons(false);xxAccountFetch=999;PullUserInfo()', event, element, target);
  dispatchLegacyAction('other()', event, element, target);
  dispatchLegacyAction('showIPv6AddrDlg(other())', event, element, target);
  assert.deepEqual(calls, [[1, '2001:db8::1, 64'], [event, element], [false], ['users']]);
  assert.equal(target.xxAccountFetch, 999);
});

test('传输只编码 SOAP 或固定 AMT 存储资源，保留文件字节', () => {
  assert.deepEqual(legacyFrame('<Envelope/>'), { body: '<Envelope/>' });
  assert.deepEqual(legacyFrame('', '/amt-storage/', 'GET'), { storage: { operation: 'list', segments: [] } });
  assert.deepEqual(legacyFrame('', '/amt-storage/Vendor/App/readme.txt', 'GET'), {
    storage: { operation: 'read', segments: ['Vendor', 'App', 'readme.txt'] },
  });
  assert.deepEqual(legacyFrame('\x00\xff', '/amt-storage/Vendor/App/file?append=', 'PUT'), {
    storage: { operation: 'write', segments: ['Vendor', 'App', 'file'], append: true, data: 'AP8=' },
  });
  assert.deepEqual(legacyFrame('', '/amt-storage/index.htm', 'GET'), {
    storage: { operation: 'read', segments: ['index.htm'] },
  });
  assert.equal(legacyFrame('', '/amt-storage/index.htm', 'PUT'), null);
  assert.equal(legacyFrame('', '/amt-storage/Vendor/App', 'DELETE'), null);
  assert.equal(legacyFrame('', '/amt-storage/Vendor/../readme.txt', 'GET'), null);
  assert.equal(legacyFrame('', '/amt-storage/Vendor/App/file?x=&append=', 'PUT'), null);
  assert.equal(legacyFrame('', '/wsman', 'GET'), null);

  const flat = parseStorageListing(JSON.stringify({ content: [
    { vendor: 'Demo', app: 'App', name: 'test.dat', size: '411' },
    { vendor: 'Demo', app: '..', name: 'ignored.dat', size: 5 },
    { vendor: 'Demo', app: 'App', name: 'ignored.dat', size: 'unknown' },
    { vendor: '__proto__', app: 'App', name: 'test.dat', size: 10 },
  ] }));
  assert.equal(Object.getPrototypeOf(flat), null);
  assert.equal(flat.Demo.App['test.dat'].size, 411);
  assert.equal(flat.Demo.App['ignored.dat'], undefined);
  assert.equal(flat.__proto__.App['test.dat'].size, 10);
  const tree = parseStorageListing('{"content":{"index.htm":{"size":6},"Demo":{"App":{"notes.txt":{"size":33}}}}}');
  assert.equal(tree['']['']['index.htm'].size, 6);
  assert.equal(tree.Demo.App['notes.txt'].size, 33);
});

test('高级连接用同源短时票据串行查询，管理员断开后不会重连', async () => {
  const requests = [];
  const sockets = [];
  const results = [];
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 0;
    sent = [];
    constructor(url) { super(); this.url = url; sockets.push(this); }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
    send(text) { this.sent.push(JSON.parse(text)); }
    receive(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
    close(code = 1000) {
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code }));
    }
  }
  const closeMessages = [];
  const comm = createLegacyComm({
    deviceId: 'fake-amt', origin: 'https://console.example.invalid', Socket: FakeSocket,
    onClosed: (message) => closeMessages.push(message),
    request: async (url, options) => {
      requests.push({ url, options });
      return url === '/api/session' ? Response.json({ csrfToken: 'test-csrf' }) : Response.json({ ticket: 'test-ticket' });
    },
  });
  const onResult = (...args) => results.push(args);
  comm.PerformAjax('<Envelope/>', onResult, 'soap');
  comm.PerformAjax('', onResult, 'file', 0, '/amt-storage/Vendor/App/file', 'GET');
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].options.headers['X-CSRF-Token'], 'test-csrf');
  assert.deepEqual(JSON.parse(requests[1].options.body), { deviceId: 'fake-amt', kind: 'advanced' });
  assert.equal(sockets[0].url, 'wss://console.example.invalid/api/stream?ticket=test-ticket');
  const socket = sockets[0];
  socket.open();
  assert.deepEqual(socket.sent, [{ body: '<Envelope/>' }]);
  socket.receive({ status: 200, body: '<Reply/>', amtVersion: '12.0.0' });
  assert.equal(comm.amtVersion, '12.0.0');
  assert.equal(socket.sent.length, 2);
  socket.receive({ status: 200, body: 'AP8=' });
  assert.deepEqual(results, [['<Reply/>', 200, 'soap'], ['\x00\xff', 200, 'file']]);
  socket.close(4423);
  comm.PerformAjax('<Envelope/>', onResult, 'closed');
  await setImmediate();
  assert.equal(sockets.length, 1);
  assert.deepEqual(closeMessages, ['管理员已断开这条连接。']);
});
