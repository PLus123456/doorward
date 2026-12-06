import { timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { createTransport, transportContext, requestPath, setHeaders, serveStatic } from './hosting.mjs';
import { openStore } from './store.mjs';
import { openAudit } from './audit.mjs';
import { createActiveRegistry } from './active.mjs';
import { createIdentity } from './identity.mjs';
import { migrateWebhookSettings } from './identity-settings.mjs';
import { ApiError } from './errors.mjs';
import { recordDenial } from './audit-routing.mjs';
import { StartupError } from './ops-log.mjs';

const unauthenticated = () => new ApiError(401,'unauthenticated','请先登录。');
const forbidden = () => new ApiError(403,'forbidden','当前账户没有权限。');
const missing = () => new ApiError(404,'not_found','没有找到这项内容。');
const csrf = () => new ApiError(403,'csrf','请求来源或验证令牌不正确，请刷新页面后重试。');
const publicLogin = new Set(['/api/auth/login','/api/auth/totp']);

function requireReady(ctx, account = false) {
  if (!ctx.user) throw unauthenticated();
  if (!account && (ctx.user.mustChangePassword || ctx.user.mustEnrollTotp))
    throw new ApiError(403,'setup_required','请先完成账户设置。');
}
function equalToken(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || left.length > 256) return false;
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a,b);
}
function hasSameOrigin(ctx, strict) {
  const {origin, 'sec-fetch-site':site} = ctx.req.headers;
  return site !== 'cross-site' && (origin !== undefined ? origin === ctx.origin : !strict && site === 'same-origin');
}
function sameOrigin(ctx, strict) {
  if (!hasSameOrigin(ctx,strict)) throw csrf();
}
async function jsonBody(req, max) {
  const type = (req.headers['content-type'] ?? '').split(';')[0].toLowerCase().trim();
  const oversize = () => new ApiError(413,'validation','请求内容超过大小限制。');
  if (Number(req.headers['content-length']) > max) throw oversize();
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    bytes += chunk.length;
    if (bytes > max) throw oversize();
    chunks.push(chunk);
  }
  if (!bytes) return {};
  if (type !== 'application/json' || req.headers['content-encoding'])
    throw new ApiError(415,'validation','请求需要使用 UTF-8 JSON。');
  try {
    const object = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    if (object && typeof object === 'object' && !Array.isArray(object)) return object;
  } catch {}
  throw new ApiError(422,'validation','请求中的 JSON 对象无效。');
}
function reply(res, status, object) {
  res.statusCode = status;
  if (status === 204) return res.end();
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.end(JSON.stringify(object));
}
function accountPath(path) {
  return path === '/api/session' || path === '/api/session/touch' || path === '/api/auth/logout' || path.startsWith('/api/account/');
}
async function commonRoutes(ctx, runtime) {
  const {path,method,query,user} = ctx;
  if (method === 'GET' && path === '/api/audit') {
    ctx.send(200,runtime.audit.query(query,user.role === 'admin' ? null : {id:user.id, username:user.username}));
  } else if (method === 'GET' && path === '/api/audit/export.csv') {
    if (user.role !== 'admin') throw forbidden();
    const csv = runtime.audit.csv(query);
    const released = new Promise(resolve => csv.once('close',resolve));
    const stop = () => {
      if (ctx.res.writableNeedDrain) ctx.res.destroy();
    };
    try {
      ctx.res.setHeader('Content-Type','text/csv; charset=utf-8');
      ctx.res.setHeader('Content-Disposition','attachment; filename="audit.csv"');
      ctx.res.setTimeout(30_000,stop);
      await pipeline(csv,ctx.res);
    } catch (error) {
      if (!ctx.res.destroyed || !['ERR_STREAM_PREMATURE_CLOSE','ECONNRESET'].includes(error.code)) throw error;
    } finally {
      ctx.res.removeListener('timeout',stop);
      csv.destroy();
      await released;
    }
  } else if (method === 'GET' && path === '/api/active-sessions') {
    ctx.send(200,runtime.active.list().filter(s => user.role === 'admin' || runtime.active.owns(s.id,user.id)));
  } else if (method === 'DELETE' && /^\/api\/active-sessions\/[^/]+$/.test(path)) {
    const id = path.split('/').pop();
    if (user.role !== 'admin' && !runtime.active.owns(id,user.id)) throw missing();
    if (!runtime.active.kick(id,'kicked',{user:user.username,ip:ctx.ip})) throw missing();
    ctx.send(204);
  } else return false;
  return true;
}

export async function launch(config, install = () => ({})) {
  const store = openStore(config);
  let audit, features, server, runtime;
  const sockets = new Set();
  let closing;
  function close() {
    if (closing) return closing;
    closing = (async () => {
      const stopped = server?.listening ? new Promise(resolve => server.close(resolve)) : null;
      try {
        await features?.close?.();
      } finally {
        for (const socket of sockets) socket.destroy();
        await stopped;
        try { runtime?.identity?.close(); }
        finally { try { audit?.close(); } finally { store.close(); } }
      }
    })();
    return closing;
  }
  try {
    try { audit = openAudit(config,store); } catch (error) { throw new StartupError('audit_open',error); }
    try { migrateWebhookSettings(store, config); } catch (error) { throw new StartupError('data_open',error); }
    runtime = {config,store,audit,active:createActiveRegistry(),version:'0.1.0',startedAt:new Date().toISOString()};
    runtime.identity = createIdentity(runtime);
    function context(req, res) {
      const path = requestPath(req);
      const transport = transportContext(config,req);
      const ctx = {req,res,path,method:req.method,...transport,query:new URL(req.url,transport.origin).searchParams,
        user:null,session:null,body:{},send:(status,data) => {
          if (status < 300 && ctx.session && !['GET','HEAD'].includes(ctx.method)) runtime.identity.touchSession(ctx.session.id);
          return reply(res,status,data);
        }};
      ctx.audit = (type,summary,ok=true,details={},device=null) => {
        const event = {type,summary,ok,details,ip:ctx.ip,user:ctx.user?.username ?? null,uid:ctx.user?.id ?? null,
          deviceId:device?.id ?? null,deviceName:device?.name ?? null};
        if (type === 'denied') return ctx.user ? audit.denial(event) : audit.anonymous(event);
        return audit.record(event);
      };
      return ctx;
    }
    runtime.recordDenial = (ctx, error, options = {}) => {
      if (!ctx) {
        const req = options.req;
        let path;
        if (req) { try { path = requestPath(req); } catch {} }
        ctx = {req, method:req?.method, path, ip:config.trustProxy ? '' : req?.socket.remoteAddress ?? ''};
        if (req) {
          // 拒绝未知升级入口时仍能关联合法会话。传输身份不可信时只归入匿名分区。
          try { Object.assign(ctx,transportContext(config,req)); runtime.identity.authenticate(ctx); } catch {}
        }
      }
      // 请求可能在校验 Origin 之前就被首次设置或路由守卫拒绝。
      const untrustedOrigin = Boolean(ctx.user) && !hasSameOrigin(ctx,options.upgrade === true);
      recordDenial(audit,ctx,error,{...options,untrustedOrigin});
    };
    runtime.upgradeContext = async req => {
      let ctx;
      try {
        audit.assertWritable();
        ctx = context(req,null);
        await runtime.identity.authenticate(ctx);
        sameOrigin(ctx,true);
        requireReady(ctx);
        return ctx;
      } catch (error) { runtime.recordDenial(ctx,error,{upgrade:true,req}); throw error; }
    };
    try { features = await install(runtime); } catch (error) { throw new StartupError('service_setup',error); }
    async function dispatch(req,res) {
      let ctx;
      try {
        setHeaders(res,{https:!!req.socket.encrypted,legacy:false});
        ctx = context(req,res);
        setHeaders(res,{https:ctx.https,legacy:false});
        const {path,method} = ctx;
        if (path === '/healthz' && method === 'GET') {
          try { audit.assertWritable(); } catch { return ctx.send(503,{ok:false}); }
          return ctx.send(200,{ok:true});
        }
        const api = path === '/api' || path.startsWith('/api/');
        const legacy = path === '/legacy' || path.startsWith('/legacy/');
        if (api || legacy) {
          await runtime.identity.authenticate(ctx);
          const login = method === 'POST' && publicLogin.has(path);
          if (!login) requireReady(ctx,api && accountPath(path));
          if (!['GET','HEAD'].includes(method)) audit.assertWritable();
          if (!['GET','HEAD'].includes(method)) {
            sameOrigin(ctx,false);
            if (!login && !equalToken(req.headers['x-csrf-token'],ctx.session?.csrfToken)) throw csrf();
            ctx.body = await jsonBody(req,config.maxBodyBytes);
            audit.assertWritable();
            // 读取慢请求期间，会话可能已被踢出，角色或首次设置状态也可能已经改变。
            if (!login) {
              const binding = runtime.identity.validateSession(ctx.session.id);
              if (!binding) throw unauthenticated();
              Object.assign(ctx,binding);
              requireReady(ctx,api && accountPath(path));
            }
          }
          if (api) {
            if (await runtime.identity.handle(ctx) || await commonRoutes(ctx,runtime) || await features.handle?.(ctx)) return;
            throw missing();
          }
          if (ctx.user.role !== 'admin') throw forbidden();
          if (!['GET','HEAD'].includes(method)) throw missing();
          if (!features.authorizeLegacy) throw missing();
          await features.authorizeLegacy(ctx);
        }
        if (await serveStatic(ctx,runtime)) return;
        throw missing();
      } catch (e) {
        const safe = e instanceof ApiError ? e : new ApiError(500,'internal','服务器未能完成请求。');
        try { runtime.recordDenial(ctx,safe,{req}); } catch {
          if (!res.headersSent) return reply(res,503,{error:'internal',message:'操作记录暂时无法写入。'});
        }
        if (res.headersSent) return res.destroy();
        if (safe.extra.retryAfterSec) res.setHeader('Retry-After',String(safe.extra.retryAfterSec));
        if (safe.status === 413) res.setHeader('Connection','close');
        reply(res,safe.status,{error:safe.code,message:safe.message,...safe.extra});
      }
    }
    try {
      server = createTransport(config,(req,res) => {
        dispatch(req,res).catch(() => res.destroy());
      });
    } catch (error) { throw new StartupError('transport_config',error); }
    server.on('connection', socket => { sockets.add(socket); socket.once('close',() => sockets.delete(socket)); });
    server.on('upgrade',(req,socket,head) => {
      if (features.upgrade) Promise.resolve(features.upgrade(req,socket,head)).catch(() => socket.destroy());
      else {
        try { runtime.recordDenial(null,unauthenticated(),{req,upgrade:true}); } finally { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); }
      }
    });
    await new Promise((resolve,reject) => {
      server.once('error',reject);
      server.listen(config.port,config.host,() => { server.off('error',reject); resolve(); });
    });
    if (config.port === 0) {
      config.port = server.address().port;
      const actual = new URL(config.origin);
      actual.port = String(config.port);
      config.origin = actual.origin;
    }
    features.start?.();
    return {runtime,server,origin:config.origin,close};
  } catch (error) { await close(); throw error; }
}
