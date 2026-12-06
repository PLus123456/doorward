import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createTransport, requestPath, serveStatic, setHeaders, transportContext } from '../hosting.mjs';

const frontEnd = '<!doctype html><html><body><div id="root">front end</div></body></html>';
const legacyPage = '<!doctype html><html><body>legacy</body></html>';

async function tempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'amt-hosting-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function fixtureFile(directory, filename, data) {
  const path = join(directory, filename);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
  return path;
}

async function listen(t, options = {}, user = null) {
  const config = { allowHttp: true, host: '127.0.0.1', origin: 'http://127.0.0.1', ...options };
  const serve = async (req, res) => {
    const transport = transportContext(config, req);
    const path = requestPath(req);
    setHeaders(res, transport);
    const ctx = { ...transport, req, res, path, user };
    if (path === '/transport') return res.end(JSON.stringify(transport));
    if (await serveStatic(ctx, { config })) return;
    res.statusCode = 404;
    res.end();
  };
  const server = createTransport(config, (req, res) => {
    serve(req, res).catch(error => {
      if (res.headersSent) return res.destroy(error);
      res.statusCode = error.status ?? 500;
      res.end(error.code ?? error.name);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, config.host, resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  if (!config.trustProxy) {
    const origin = new URL(config.origin);
    origin.port = String(port);
    config.origin = origin.origin;
  }
  return (path, { method = 'GET', headers = { Host: new URL(config.origin).host }, ca } = {}) =>
    new Promise((resolve, reject) => {
      const request = config.tls ? httpsRequest : httpRequest;
      const req = request({
        hostname: config.host, port, path, method, headers, ca, servername: 'localhost', agent: false,
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({
          status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString(),
        }));
      });
      req.on('error', reject);
      req.end();
    });
}

test('请求目标只解码一次并保留应用的路径边界', () => {
  assert.equal(requestPath({ url: '/devices/%E7%94%B2?tab=overview' }), '/devices/甲');
  assert.equal(requestPath({ url: '/legacy/?device=dev-1&panel=8&embed=1' }), '/legacy/');
  for (const url of ['https://console.example/', '//console.example/', '/a//b', '/a/./b', '/a/%2e%2e/b',
    '/a%2fb', '/a%5cb', '/a%2520b', '/a%00b', '/a%ZZ', '/a#fragment']) {
    assert.throws(() => requestPath({ url }), { status: 422, code: 'validation' }, url);
  }
});

test('明文需显式启用，直接连接依据固定 Host 与对端地址', async t => {
  assert.throws(() => createTransport({ allowHttp: false }), /显式允许明文/);
  const request = await listen(t);
  const response = await request('/transport');
  const { origin } = JSON.parse(response.body);
  const host = new URL(origin).host;
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(JSON.parse(response.body), { origin, https: false, ip: '127.0.0.1' });
  assert.equal(response.headers['strict-transport-security'], undefined);

  const forwarded = await request('/transport', {
    headers: { Host: host, 'X-Forwarded-Host': 'console.example', 'X-Forwarded-Proto': 'https',
      'X-Forwarded-For': '192.0.2.30' },
  });
  assert.deepEqual(JSON.parse(forwarded.body), { origin, https: false, ip: '127.0.0.1' });
  assert.equal((await request('/transport', { headers: { Host: 'console.example' } })).status, 403);
  assert.equal((await request('/transport', {
    headers: ['Host', host, 'Host', 'console.example'],
  })).status, 403);
});

test('可信代理只接受回环连接的单值 HTTPS 声明', async t => {
  const origin = 'https://console.example';
  const config = { allowHttp: false, trustProxy: true, origin };
  assert.throws(() => createTransport({ ...config, host: '0.0.0.0' }), /只监听回环地址/);
  assert.throws(() => transportContext(config, {
    socket: { remoteAddress: '192.0.2.10' },
    headersDistinct: { host: ['console.example'], 'x-forwarded-proto': ['https'] },
  }), { status: 403, code: 'forbidden' });

  const request = await listen(t, config);
  const headers = { Host: 'CONSOLE.example:443', 'X-Forwarded-Proto': 'https' };
  const response = await request('/transport', { headers: { ...headers, 'X-Forwarded-For': '2001:db8:0::14' } });
  assert.deepEqual(JSON.parse(response.body), { origin, https: true, ip: '2001:db8::14' });
  assert.match(response.headers['strict-transport-security'], /^max-age=\d+$/);
  assert.equal((await request('/transport')).status, 403);
  assert.equal((await request('/transport', { headers: { ...headers, 'X-Forwarded-Proto': 'http' } })).status, 403);
  assert.equal((await request('/transport', { headers: { ...headers, 'X-Forwarded-Proto': 'https, https' } })).status, 403);
  assert.equal((await request('/transport', {
    headers: ['Host', 'console.example', 'X-Forwarded-Proto', 'https', 'X-Forwarded-Proto', 'https'],
  })).status, 403);
});

test('反向代理区分单值 IP，无法验证的地址共享同一来源', async t => {
  const origin = 'https://console.example';
  const request = await listen(t, { allowHttp: false, trustProxy: true, origin });
  const headers = { Host: 'console.example', 'X-Forwarded-Proto': 'https' };
  const first = await request('/transport', { headers: { ...headers, 'X-Forwarded-For': '192.0.2.10' } });
  const second = await request('/transport', { headers: { ...headers, 'X-Forwarded-For': '::ffff:192.0.2.20' } });
  assert.equal(JSON.parse(first.body).ip, '192.0.2.10');
  assert.equal(JSON.parse(second.body).ip, '192.0.2.20');
  for (const candidate of [
    headers,
    { ...headers, 'X-Forwarded-For': 'invalid' },
    { ...headers, 'X-Forwarded-For': '192.0.2.10, 192.0.2.20' },
    { ...headers, 'X-Forwarded-For': 'fe80::1%some-zone' },
    ['Host', 'console.example', 'X-Forwarded-Proto', 'https', 'X-Forwarded-For', '192.0.2.10',
      'X-Forwarded-For', '192.0.2.10'],
  ]) {
    const response = await request('/transport', { headers: candidate });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { origin, https: true, ip: '' });
  }
});

test('直接 TLS 加载临时证书并发送 HSTS', async t => {
  const directory = await tempDir(t);
  const appDist = join(directory, 'app');
  const tls = { certFile: join(directory, 'cert.pem'), keyFile: join(directory, 'key.pem') };
  const generated = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-out', tls.certFile, '-keyout', tls.keyFile,
  ]);
  if (generated.error?.code === 'ENOENT') return t.skip('环境缺少 openssl 来生成本地测试证书');
  assert.equal(generated.status, 0, generated.stderr?.toString());
  await fixtureFile(appDist, 'index.html', frontEnd);
  const request = await listen(t, { tls, appDist, allowHttp: false, origin: 'https://localhost' });
  const ca = await readFile(tls.certFile);
  const response = await request('/transport', { ca });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).https, true);
  assert.ok(response.headers['strict-transport-security']);
  assert.equal((await request('/', { ca })).body, frontEnd);
  assert.equal((await request('/_amt-console/http-warning.js', { ca })).status, 404);
});

test('前端静态文件和页面回退保留严格 CSP，只发布公开构建产物', async t => {
  const directory = await tempDir(t);
  const appDist = join(directory, 'app');
  const legacyDist = join(directory, 'legacy');
  const sdkRoot = join(directory, 'sdk');
  const dataDir = join(appDist, 'state');
  const privateFile = await fixtureFile(directory, 'private.json', 'private fixture');
  await Promise.all([
    fixtureFile(appDist, 'index.html', frontEnd),
    fixtureFile(appDist, 'assets/main.js', 'console.log(1)'),
    fixtureFile(appDist, '.private.json', 'hidden fixture'),
    fixtureFile(dataDir, 'store.json', 'state fixture'),
    fixtureFile(legacyDist, 'index.html', legacyPage),
    fixtureFile(sdkRoot, 'index.js', 'export default {}'),
    fixtureFile(sdkRoot, 'private.js', 'private SDK fixture'),
  ]);
  await symlink(privateFile, join(appDist, 'outside.json'));
  const request = await listen(t, { appDist, legacyDist, sdkRoot, dataDir });
  const page = await request('/devices/device-1/desktop');
  assert.equal(page.status, 200);
  assert.match(page.body, /<div id="root">front end<\/div>/);
  assert.match(page.body, /<aside id="amt-console-http-warning" role="status">现在是明文 HTTP/);
  assert.match(page.body, /<script defer src="\/_amt-console\/http-warning.js"><\/script>/);
  assert.equal(Number(page.headers['content-length']), Buffer.byteLength(page.body));
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'self'/);
  assert.match(page.headers['content-security-policy'], /connect-src 'self' ws:\/\/127\.0\.0\.1:\d+/);
  assert.doesNotMatch(page.headers['content-security-policy'], /unsafe-inline|unsafe-eval/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.match(page.headers['permissions-policy'], /camera=\(\)/);
  const warningFile = await request('/_amt-console/http-warning.js');
  assert.equal(warningFile.status, 200);
  const fallback = { hidden: false, textContent: '原来的明文提示' };
  let appBanner = null;
  let updateWarning;
  const app = {
    textContent: fallback.textContent,
    querySelector(selector) {
      assert.equal(selector, '[data-amt-http-warning]');
      return appBanner;
    },
  };
  runInNewContext(warningFile.body, {
    document: { getElementById: id => ({ root: app, 'amt-console-http-warning': fallback })[id] },
    MutationObserver: class {
      constructor(update) { updateWarning = update; }
      observe(target) { assert.equal(target, app); }
    },
  });
  assert.equal(fallback.hidden, false, '同样的文字不能替代应用告警的标记');
  appBanner = { textContent: '更新后的明文提示' };
  updateWarning();
  assert.equal(fallback.hidden, true, '应用告警出现后应隐藏服务端提示');
  appBanner = null;
  updateWarning();
  assert.equal(fallback.hidden, false, '应用告警卸载后应恢复服务端提示');
  assert.equal((await request('/_amt-console/http-warning.css')).status, 200);
  assert.equal((await request('/assets/main.js')).headers['content-type'], 'text/javascript; charset=utf-8');
  const head = await request('/assets/main.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal(head.headers['content-length'], String(Buffer.byteLength('console.log(1)')));
  assert.equal((await request('/sdk/index.js')).body, 'export default {}');
  for (const url of ['/api/missing', '/assets/absent.js', '/.private.json', '/state/store.json', '/outside.json',
    '/webrelay.ashx', '/legacy/', '/sdk/private.js']) {
    assert.equal((await request(url)).status, 404, url);
  }
});

test('演示页以及资源只在演示模式开放', async t => {
  const directory = await tempDir(t);
  const sdkRoot = join(directory, 'sdk');
  await Promise.all([
    fixtureFile(sdkRoot, 'demo/index.html', 'SDK demo'),
    fixtureFile(sdkRoot, 'demo/demo.js', 'export default {}'),
    fixtureFile(sdkRoot, 'demo/style.css', 'body { margin: 0 }'),
  ]);
  const config = { appDist: join(directory, 'missing'), sdkRoot };
  const production = await listen(t, { ...config, mode: 'production' });
  for (const path of [
    '/sdk/demo', '/sdk/demo/', '/sdk/demo/index.html', '/sdk/demo/demo.js', '/sdk/demo/style.css',
    '/sdk/%64emo/', '/SDK/Demo/',
  ]) {
    const response = await production(path);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.location, undefined);
  }
  assert.equal((await production('/sdk/demo/index.html', { method: 'HEAD' })).status, 404);
  assert.doesNotMatch((await production('/')).body, /sdk\/demo/);

  const demo = await listen(t, { ...config, mode: 'demo' });
  assert.match((await demo('/')).body, /href="\/sdk\/demo\/"/);
  const redirect = await demo('/sdk/demo?device=dev-1');
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.location, '/sdk/demo/?device=dev-1');
  assert.equal((await demo('/sdk/demo/')).body, 'SDK demo');
  assert.equal((await demo('/sdk/demo/index.html')).body, 'SDK demo');
  assert.equal((await demo('/sdk/demo/demo.js')).status, 200);
  assert.equal((await demo('/sdk/demo/style.css')).status, 200);
});

test('未构建前端显示提示，只有管理员能取高级控制台产物', async t => {
  const directory = await tempDir(t);
  const legacyDist = join(directory, 'legacy');
  await fixtureFile(legacyDist, 'index.html', legacyPage);
  await fixtureFile(legacyDist, 'scriptblocks.txt', 'static');
  await fixtureFile(legacyDist, 'private.html', 'unreleased');
  const config = { appDist: join(directory, 'missing'), legacyDist };
  const operator = await listen(t, config, { role: 'operator' });
  const admin = await listen(t, config, { role: 'admin' });
  const missing = await operator('/');
  assert.equal(missing.status, 200);
  assert.match(missing.body, /尚未构建/);
  assert.match(missing.body, /现在是明文 HTTP/);
  assert.equal((await operator('/legacy/scriptblocks.txt')).status, 404);
  assert.equal((await admin('/legacy')).headers.location, '/legacy/');
  const page = await admin('/legacy/?device=dev-1&panel=8&embed=1');
  assert.match(page.body, /现在是明文 HTTP/);
  assert.match(page.body, /legacy<\/body>/);
  const iframe = await admin('/legacy/?device=dev-1&panel=8&embed=1', { headers: { 'Sec-Fetch-Dest': 'iframe' } });
  assert.equal(iframe.body, legacyPage);
  assert.match(page.headers['content-security-policy'], /style-src 'self' 'unsafe-inline'/);
  assert.match(page.headers['content-security-policy'], /script-src 'self'; script-src-attr 'none'/);
  assert.match(page.headers['content-security-policy'], /frame-src 'none'/);
  assert.equal((await admin('/legacy/scriptblocks.txt')).body, 'static');
  assert.equal((await admin('/legacy/private.html')).status, 404);
});
