import { constants, readFileSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { ApiError } from './errors.mjs';

const appDist = fileURLToPath(new URL('../app/dist/', import.meta.url));
const legacyDist = fileURLToPath(new URL('./dist/legacy/', import.meta.url));
const sdkRoot = fileURLToPath(new URL('../sdk/', import.meta.url));
const htmlType = 'text/html; charset=utf-8';
const sdkFiles = new Set([
  'index.js', 'stream.js', 'desktop.js', 'terminal.js', 'media.js', 'keys.js', 'bytes.js',
  'vendored/amt-ider.js', 'vendored/amt-terminal.js', 'vendored/zlib.js',
  'demo/index.html', 'demo/demo.js', 'demo/style.css',
]);
const contentTypes = new Map([
  ['.html', htmlType],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
]);
const noAppPage = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>AMT 跳板机</title><main><h1>AMT 跳板机</h1>' +
  '<p>服务已启动，工作台前端尚未构建。</p><p><a href="/sdk/demo/">打开 SDK 演示页</a></p>';
const httpWarning = '现在是明文 HTTP：登录密码和远程画面在局域网里没有加密。';
const warningCssPath = '/_amt-console/http-warning.css';
const warningScriptPath = '/_amt-console/http-warning.js';
const warningCss = `
#amt-console-http-warning {
  position: sticky;
  inset-block-start: 0;
  z-index: 10000;
  background: var(--orange-wash, #fcefdc);
  color: var(--orange, #9a4d00);
  padding: .5rem 1rem;
  font: 14px/1.5 system-ui, sans-serif;
}
`;
const warningScript = `
(() => {
  const fallback = document.getElementById('amt-console-http-warning');
  const app = document.getElementById('root');
  if (!fallback || !app) return;
  const text = fallback.textContent.trim();
  const update = () => { fallback.hidden = app.textContent.includes(text); };
  new MutationObserver(update).observe(app, { childList: true, characterData: true, subtree: true });
  update();
})();
`;

export function createTransport(config, callback) {
  const options = {
    maxHeaderSize: 16 * 1024,
    headersTimeout: 10_000,
    requestTimeout: 30_000,
    connectionsCheckingInterval: 1000,
    keepAliveTimeout: 5000,
  };
  let server;
  if (config.trustProxy) {
    if (config.tls || !['127.0.0.1', '::1'].includes(config.host)) {
      throw new Error('可信代理模式要求后端只监听回环地址，由代理终结 TLS。');
    }
    server = http.createServer(options, callback);
  } else if (config.tls) {
    server = https.createServer({
      ...options,
      cert: readFileSync(config.tls.certFile),
      key: readFileSync(config.tls.keyFile),
      minVersion: 'TLSv1.2',
      handshakeTimeout: 10_000,
    }, callback);
  } else if (config.allowHttp === true) {
    server = http.createServer(options, callback);
  } else {
    throw new Error('请配置 HTTPS 或显式允许明文 HTTP。');
  }
  // 总长度已受限，保留所有头以检查 Host 和代理头是否重复。
  server.maxHeadersCount = 0;
  return server;
}

function clientIp(address) {
  if (isIP(address) !== 6) return address;
  const normalized = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(normalized);
  if (!mapped) return normalized;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function transportContext(config, req) {
  const origin = new URL(config.origin);
  const hosts = req.headersDistinct.host ?? [];
  const requestedHost = hosts.length === 1 ? hosts[0].toLowerCase() : '';
  const defaultPort = origin.protocol === 'https:' ? 443 : 80;
  if (requestedHost !== origin.host &&
      (origin.port || requestedHost !== `${origin.host}:${defaultPort}`)) {
    throw new ApiError(403, 'forbidden', '请求主机与本站配置不符。');
  }

  let ip = clientIp(req.socket.remoteAddress?.split('%')[0] ?? '');
  let encrypted = req.socket.encrypted === true;
  if (config.trustProxy) {
    const proto = req.headersDistinct['x-forwarded-proto'] ?? [];
    if (!['127.0.0.1', '::1'].includes(ip) || proto.length !== 1 || proto[0] !== 'https') {
      throw new ApiError(403, 'forbidden', '请求必须经由本机 HTTPS 代理。');
    }
    const forwarded = req.headersDistinct['x-forwarded-for'];
    if (forwarded) {
      if (forwarded.length !== 1 || !isIP(forwarded[0]) || forwarded[0].includes('%')) {
        throw new ApiError(422, 'validation', '代理来源地址无效。');
      }
      ip = clientIp(forwarded[0]);
    }
    encrypted = true;
  }

  if (origin.protocol !== (encrypted ? 'https:' : 'http:') ||
      (!encrypted && config.allowHttp !== true)) {
    throw new ApiError(403, 'forbidden', '请求传输协议与本站配置不符。');
  }
  return { origin: origin.origin, https: encrypted, ip };
}

export function requestPath(req) {
  const target = req.url ?? '';
  const pathname = target.split('?', 1)[0];
  const invalid = () => new ApiError(422, 'validation', '请求路径无效。');
  if (!pathname.startsWith('/') || /[\\#\x00-\x20\x7f]/.test(target) || /%(?:2f|5c)/i.test(pathname)) {
    throw invalid();
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw invalid();
  }
  // 在 URL 规范化前校验，确保路由和文件查找只按同一个路径处理。
  if (decoded.includes('//') || /[%?#\\\x00-\x1f\x7f]/.test(decoded) ||
      decoded.split('/').some(part => part === '.' || part === '..')) {
    throw invalid();
  }
  return decoded;
}

export function setHeaders(res, { https, legacy = false, origin } = {}) {
  const websocket = origin ? ` ${new URL(origin).origin.replace(/^http(s?):/, 'ws$1:')}` : '';
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "script-src-attr 'none'",
    legacy ? "style-src 'self' 'unsafe-inline'" : "style-src 'self'",
    "img-src 'self' data: blob:",
    `connect-src 'self'${websocket}`,
    legacy ? "frame-src 'none'" : "frame-src 'self'",
    "frame-ancestors 'self'",
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    legacy ? "form-action 'none'" : "form-action 'self'",
  ].join('; '));
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Cache-Control', 'no-store');
  if (https) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  else res.removeHeader('Strict-Transport-Security');
}

function inside(directory, path) {
  const child = relative(directory, path);
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

async function existingPath(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}

function sendBody(ctx, config, body, type, legacy = false) {
  const { req, res, https } = ctx;
  setHeaders(res, { https, legacy, origin: config.origin });
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

function withHttpWarning(page, legacy) {
  const script = legacy ? '' : `<script defer src="${warningScriptPath}"></script>`;
  const warning = `<link rel="stylesheet" href="${warningCssPath}">` +
    `<aside id="amt-console-http-warning" role="status">${httpWarning}</aside>${script}`;
  const openingBody = /<body(?=\s|>)(?:[^"'<>]|"[^"]*"|'[^']*')*>/i;
  if (openingBody.test(page)) return page.replace(openingBody, tag => tag + warning);
  const headEnd = page.search(/<\/head\s*>/i);
  const offset = headEnd === -1
    ? /^\s*(?:<!doctype[^>]*>\s*)?(?:<html\b[^>]*>\s*)?/i.exec(page)[0].length
    : page.indexOf('>', headEnd) + 1;
  return page.slice(0, offset) + warning + page.slice(offset);
}

async function sendFile(ctx, config, directory, filename, { legacy = false, warnHttp = false } = {}) {
  const type = contentTypes.get(extname(filename).toLowerCase());
  if (!type) return false;
  const root = await existingPath(directory);
  if (!root) return false;
  const path = await existingPath(resolve(root, filename));
  if (!path || !inside(root, path)) return false;
  if (config.dataDir) {
    const data = await existingPath(config.dataDir);
    if (data && inside(data, path)) return false;
  }

  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return false;
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return false;
    const { req, res, https } = ctx;
    if (!https && warnHttp && type === htmlType) {
      const page = await file.readFile('utf8');
      return sendBody(ctx, config, withHttpWarning(page, legacy), type, legacy);
    }
    setHeaders(res, { https, legacy, origin: config.origin });
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', stat.size);
    if (req.method === 'HEAD') {
      res.end();
    } else {
      try {
        await pipeline(file.createReadStream({ autoClose: false }), res);
      } catch (error) {
        if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
      }
    }
    return true;
  } finally {
    await file.close();
  }
}

function redirect(ctx, config, location) {
  const queryAt = ctx.req.url.indexOf('?');
  const query = queryAt === -1 ? '' : ctx.req.url.slice(queryAt);
  setHeaders(ctx.res, { https: ctx.https, origin: config.origin });
  ctx.res.writeHead(308, { Location: location + query });
  ctx.res.end();
  return true;
}

export async function serveStatic(ctx, runtime) {
  const { req, res, path, https } = ctx;
  const { config } = runtime;
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  if (path.split('/').some(segment => segment.startsWith('.'))) return false;
  if (path === '/api' || path.startsWith('/api/') || path === '/ws' || path.startsWith('/ws/')) return false;
  if (path === '/_amt-console' || path.startsWith('/_amt-console/')) {
    if (https) return false;
    if (path === warningCssPath) return sendBody(ctx, config, warningCss, contentTypes.get('.css'));
    if (path === warningScriptPath) return sendBody(ctx, config, warningScript, contentTypes.get('.js'));
    return false;
  }
  if (path === '/legacy' || path.startsWith('/legacy/')) {
    // 入口负责认证和首登状态，文件托管也限于管理员。
    if (ctx.user?.role !== 'admin') return false;
    if (path === '/legacy') return redirect(ctx, config, '/legacy/');
    const filename = path.slice('/legacy/'.length) || 'index.html';
    if (extname(filename).toLowerCase() === '.html' && filename !== 'index.html') return false;
    // 嵌入页的父页面已有提示，直接打开高级控制台时自己显示。
    const warnHttp = req.headers['sec-fetch-dest'] !== 'iframe';
    return sendFile(ctx, config, config.legacyDist ?? legacyDist, filename, { legacy: true, warnHttp });
  }
  if (path === '/sdk' || path.startsWith('/sdk/')) {
    if (path === '/sdk/demo') return redirect(ctx, config, '/sdk/demo/');
    const filename = path === '/sdk/demo/' ? 'demo/index.html' : path.slice('/sdk/'.length);
    if (!sdkFiles.has(filename)) return false;
    return sendFile(ctx, config, config.sdkRoot ?? sdkRoot, filename);
  }

  const root = config.appDist ?? appDist;
  const options = { warnHttp: true };
  if (path !== '/' && path !== '/index.html') {
    if (await sendFile(ctx, config, root, path.slice(1), options)) return true;
    if (extname(path) || path === '/assets' || path.startsWith('/assets/')) return false;
  }
  if (await sendFile(ctx, config, root, 'index.html', options)) return true;
  const warning = https ? '' : `<p>${httpWarning}</p>`;
  return sendBody(ctx, config, noAppPage + warning + '</main></html>', htmlType);
}
