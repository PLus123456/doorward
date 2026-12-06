import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openAudit } from '../audit.mjs';
import { recordDenial } from '../audit-routing.mjs';
import { ApiError } from '../errors.mjs';
import { initKey, openStore } from '../store.mjs';

test('验收 17 · 一千条路由判定只产生一条匿名聚合，已登录操作仍保留', t => {
  const dir = mkdtempSync(join(tmpdir(),'amt-routing-'));
  const config = { dataDir:join(dir,'data'), keyFile:join(dir,'master.key'), auditMaxBytes:4096 };
  let store, audit;
  t.after(() => {
    try { audit?.close(); } finally {
      try { store?.close(); } finally { rmSync(dir,{recursive:true,force:true}); }
    }
  });
  initKey(config);
  store = openStore(config);
  audit = openAudit(config,store);
  const previous = audit.record({type:'settings.update', user:'owner', ip:'本机', summary:'更新设置'});
  const ctx = {method:'GET', ip:'192.0.2.40'};
  const unauthenticated = new ApiError(401,'unauthenticated','请先登录。');
  const missing = new ApiError(404,'not_found','没有找到。');
  // 固定时钟下直接验证路由和存储边界，无需发送网络流量。
  const fixedTime = Date.now();
  t.mock.method(Date,'now',() => fixedTime);
  for (let i = 0; i < 500; i++) {
    recordDenial(audit,{...ctx,path:'/api/devices'},unauthenticated);
    recordDenial(audit,{...ctx,path:'/missing.ico'},missing);
  }
  recordDenial(audit,{...ctx,path:'/api/session'},unauthenticated);
  recordDenial(audit,{...ctx,method:'POST',path:'/api/devices'},new ApiError(422,'validation','表单无效。'));
  const { items, total } = audit.query(new URLSearchParams(),null);
  assert.equal(total,2);
  assert.ok(items.some(row => row.id === previous.id));
  const event = items.find(row => row.type === 'denied');
  assert.equal(event.user,null);
  assert.equal(event.details.route,'GET /api/devices');
  assert.equal(event.details.count,500);
});

test('已认证的拒绝带操作者和路由模板，隐藏资源编号及无关输入', () => {
  const entries = [];
  const isolated = [];
  const audit = { denial:event => entries.push(event), anonymous:event => isolated.push(event) };
  const ctx = {method:'POST',path:'/api/devices/example-device/power',ip:'192.0.2.40',user:{id:'u1',username:'viewer'}};
  recordDenial(audit,ctx,new ApiError(403,'forbidden','没有权限。'));
  assert.equal(entries[0].user,'viewer');
  assert.equal(entries[0].uid,'u1');
  assert.deepEqual(entries[0].details,{route:'POST /api/devices/:id/power',error:'forbidden'});
  recordDenial(audit,{...ctx,path:'/api/devices'},new ApiError(422,'host_not_allowed','目标不在允许范围。'));
  assert.equal(entries[1].details.route,'POST /api/devices');
  recordDenial(audit,{...ctx,path:'/api/unlisted-fixture'},new ApiError(403,'csrf','来源错误。'));
  assert.equal(entries[2].details.route,'HTTP 未匹配入口');
  const foreign = new ApiError(403,'csrf','来源错误。');
  recordDenial(audit,ctx,foreign,{untrustedOrigin:true});
  assert.equal(isolated.length,1);
  assert.equal(isolated[0].uid,'u1');
  assert.equal(entries.length,3);
});
