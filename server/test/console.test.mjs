import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codeNow } from './totp-helper.mjs';
import { launch } from '../application.mjs';
import { parseConfig } from '../config.mjs';
import { initKey } from '../store.mjs';
import { createFirstAdmin } from '../identity.mjs';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'amt-auth-'));
  let app;
  t.after(async () => { try { await app?.close(); } finally { rmSync(dir,{recursive:true,force:true}); } });
  const config = parseConfig({dataDir:join(dir,'data'),keyFile:join(dir,'key'),port:0,allowHttp:true});
  initKey(config);
  app = await launch(config);
  return app;
}

test('真实 HTTP 入口执行认证、来源、CSRF、首次设置、会话更换及审计隔离',async t => {
  const app = await fixture(t);
  const account = {username:'tester',displayName:'测试管理员',password:randomBytes(24).toString('base64url')};
  await createFirstAdmin(app.runtime,account);
  const jar = new Map();
  const cookies = () => Array.from(jar,([key,v]) => key + '=' + v).join('; ');
  async function call(method,path,{body,cookie=cookies(),origin=app.origin,csrf}={}) {
    const headers = {cookie,origin};
    if (csrf) headers['x-csrf-token'] = csrf;
    if (body) headers['content-type'] = 'application/json';
    const res = await fetch(app.origin+path,{method,headers,body:body && JSON.stringify(body)});
    for (const str of res.headers.getSetCookie()) {
      const pair = str.split(';')[0], i = pair.indexOf('=');
      jar.set(pair.slice(0,i),pair.slice(i+1));
    }
    return res;
  }
  assert.equal((await call('GET','/api/devices')).status,401);
  assert.equal((await call('GET','/legacy/')).status,401);
  assert.equal((await call('POST','/api/auth/login',{origin:'https://other.invalid',body:account})).status,403);
  assert.equal((await call('POST','/api/auth/login',{body:account})).status,200);
  const before = cookies();
  const info = await (await call('GET','/api/session')).json();
  assert.equal(info.user.mustEnrollTotp,true);
  assert.equal((await call('POST','/api/devices',{origin:'https://other.invalid',csrf:info.csrfToken})).status,403);
  assert.equal((await call('GET','/api/audit')).status,403);
  assert.equal((await call('POST','/api/account/totp/setup')).status,403);
  const setup = await (await call('POST','/api/account/totp/setup',{csrf:info.csrfToken})).json();
  const enabled = await call('POST','/api/account/totp/enable',{csrf:info.csrfToken,body:{code:codeNow(setup.secret)}});
  assert.equal(enabled.status,200);
  const {recoveryCodes} = await enabled.json();
  assert.ok(recoveryCodes.length);
  assert.ok(before !== cookies());
  assert.equal((await call('GET','/api/session',{cookie:before})).status,401);
  const current = await (await call('GET','/api/session')).json();
  const records = await (await call('GET','/api/audit')).json();
  assert.ok(records.items.some(r=>r.type === 'denied' && r.user === account.username &&
    r.details.route === 'POST /api/account/totp/setup' && r.details.error === 'csrf'));
  assert.ok(records.items.some(r=>r.type === 'denied' && r.user === null && r.details.account === account.username &&
    r.details.route === 'POST /api/devices' && r.details.error === 'setup_required'));
  assert.ok(records.items.every(r=>r.type !== 'denied' || r.details.route !== 'GET /api/session'));
  assert.ok(records.items.some(r=>r.type === 'login.ok'));
  const next = randomBytes(24).toString('base64url');
  const old = cookies();
  assert.equal((await call('POST','/api/account/password',{csrf:current.csrfToken,body:{current:account.password,next}})).status,204);
  assert.equal((await call('GET','/api/session',{cookie:old})).status,401);
  const state = readFileSync(join(app.runtime.config.dataDir,'state.json'),'utf8');
  for (const value of [account.password,next,setup.secret,...recoveryCodes]) assert.equal(state.includes(value),false);
});
