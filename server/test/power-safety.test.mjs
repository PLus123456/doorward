import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { startFakeAmt } from '../../tools/fake-amt.mjs';
import { ApiError } from '../errors.mjs';
import { requestPower, requireSafeBoot } from '../amt/power.mjs';
import { child, ns, parseSoap, resourceUri, SoapFault, soapDocument } from '../amt/soap.mjs';
import { requestWsman } from '../amt/transport.mjs';

const bootClass = 'AMT_BootSettingData';
const bootResource = resourceUri(bootClass);
const identity = '<p:InstanceID>Fake boot settings</p:InstanceID>';
const safe = `${identity}<p:ElementName>Fake boot settings</p:ElementName><p:BIOSSetup>false</p:BIOSSetup><p:UseIDER>false</p:UseIDER>`;

function bootInstance(fields) {
  const document = soapDocument('', `<p:${bootClass} xmlns:p="${bootResource}">${fields}</p:${bootClass}>`);
  return child(parseSoap(document).body, bootClass, bootResource);
}

function fault(subcodes) {
  const document = soapDocument('', `<s:Fault><s:Code><s:Value>s:Sender</s:Value>${subcodes}</s:Code></s:Fault>`);
  return new SoapFault(400, child(parseSoap(document).body, 'Fault', ns.soap));
}

function rejectsRead(error) {
  return { async get() { throw error; } };
}

function fakePowerChannel(settings, afterStage) {
  const writes = [];
  const result = { children: [{ name: 'ReturnValue', children: [], text: '0' }] };
  return {
    writes,
    async get() { return bootInstance(settings); },
    async invoke(_object, method, _fields, _references, beforeSend) {
      beforeSend?.();
      writes.push(method);
      return result;
    },
    async put(_object, fields, beforeSend) {
      beforeSend?.();
      writes.push(fields.BIOSSetup ? 'Stage' : 'Clear');
      if (fields.BIOSSetup) afterStage?.();
    },
  };
}

test('启动预检接受已读的旧版设置和明确不支持的资源', async () => {
  await requireSafeBoot(fakePowerChannel(safe));
  const unsupported = '<s:Subcode><s:Value>w:InvalidResourceURI</s:Value></s:Subcode>';
  await requireSafeBoot(rejectsRead(fault(unsupported)));
  await requireSafeBoot(rejectsRead(fault(`<s:Subcode><s:Value>a:DestinationUnreachable</s:Value>${unsupported}</s:Subcode>`)));
  await assert.rejects(requireSafeBoot(rejectsRead(fault(unsupported)), { allowUnsupported: false }), { code: 'not_available' });
});

test('启动预检拒绝只有实例编号的设置和无法确认的资源错误', async () => {
  const unknown = { code: 'not_available', hazardous: false };
  await assert.rejects(requireSafeBoot(fakePowerChannel(identity)), unknown);
  for (const status of [400, 403, 404]) await assert.rejects(requireSafeBoot(rejectsRead(new SoapFault(status))), unknown);
  const conflict = fault('<s:Subcode><s:Value>w:InvalidResourceURI</s:Value><s:Subcode><s:Value>w:AccessDenied</s:Value></s:Subcode></s:Subcode>');
  await assert.rejects(requireSafeBoot(rejectsRead(conflict)), unknown);
});

test('已有危险启动设置时不派发普通开机', async () => {
  const channel = fakePowerChannel(`${safe}<p:SecureErase>true</p:SecureErase>`);
  await assert.rejects(requestPower(channel, 'on'), { code: 'not_available', hazardous: true });
  assert.deepEqual(channel.writes, []);
});

test('权限复验失败时只回收本次已经暂存的启动设置', async () => {
  const denied = new ApiError(401, 'unauthenticated', '测试会话已结束。');
  const before = fakePowerChannel(safe);
  await assert.rejects(requestPower(before, 'on-bios', { authorize() { throw denied; } }), error => error === denied);
  assert.deepEqual(before.writes, []);

  let permitted = true;
  const staged = fakePowerChannel(safe, () => { permitted = false; });
  const cleanup = fakePowerChannel(safe);
  await assert.rejects(requestPower(staged, 'on-bios', {
    authorize() { if (!permitted) throw denied; },
    openCleanupChannel: () => cleanup,
  }), error => error === denied);
  assert.deepEqual(staged.writes, ['ChangeBootOrder', 'Stage']);
  assert.deepEqual(cleanup.writes, ['ChangeBootOrder', 'Clear']);
});

test('传输在回复假 AMT 的 Digest 质询前再次调用派发守卫', async (t) => {
  const directory = await mkdtemp('/tmp/amt-power-check-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = { socketPath: join(directory, 'amt.sock'), username: 'fixture-admin', password: randomBytes(24).toString('hex') };
  const fake = await startFakeAmt(target);
  t.after(fake.close);
  const body = soapDocument(`<a:To>/wsman</a:To><w:ResourceURI>${bootResource}</w:ResourceURI><a:Action>${ns.transfer}/Get</a:Action>`, '');
  const denied = new ApiError(401, 'unauthenticated', '测试会话已结束。');
  let checks = 0;
  await assert.rejects(requestWsman({ body, resolveTarget: () => target, beforeSend() {
    if (++checks === 2) throw denied;
  } }), error => error === denied);
  assert.equal(checks, 2);
  assert.deepEqual(fake.stats(), { requests: 1, credentialChecks: 0 });
});
