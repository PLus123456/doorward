import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { advancedOperationOutcome, checkDestructivePolicy, checkSoapRequest, containsPassword, parseAdvancedMessage } from '../relay/advanced.mjs';
import { soapDocument } from '../amt/soap.mjs';

const addressing = 'http://schemas.xmlsoap.org/ws/2004/08/addressing';
const transfer = 'http://schemas.xmlsoap.org/ws/2004/09/transfer';
const intel = 'http://intel.com/wbem/wscim/1/amt-schema/1/';
const cim = 'http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/';
const enumeration = 'http://schemas.xmlsoap.org/ws/2004/09/enumeration';

function envelope(resource, action, body = '', extra = '', to = '/wsman') {
  return `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.dmtf.org/wbem/wsman/1/wsman.xsd" xmlns:a="${addressing}"><s:Header><a:Action>${action}</a:Action><a:To>${to}</a:To><w:ResourceURI>${resource}</w:ResourceURI>${extra}</s:Header><s:Body>${body}</s:Body></s:Envelope>`;
}

function writeBoot(properties) {
  const resource = `${intel}AMT_BootSettingData`;
  return envelope(resource, `${transfer}/Put`, `<AMT_BootSettingData xmlns="${resource}">${properties}</AMT_BootSettingData>`);
}

test('高级 SOAP 仅接受合法目标、命名空间及匹配的动作和主体', () => {
  const resource = `${intel}AMT_GeneralSettings`;
  const get = `${transfer}/Get`;
  const safe = envelope(resource, get, '', `<a:ReplyTo><a:Address>${addressing}/role/anonymous</a:Address></a:ReplyTo>`);
  assert.doesNotThrow(() => checkSoapRequest(safe));
  const invalid = [
    envelope(resource, get, '', '', '/amt-storage/'),
    envelope(resource, get, '', `<a:Action>${transfer}/Delete</a:Action>`),
    envelope(resource, get, '<r:Unexpected xmlns:r="urn:example"/>'),
    envelope(resource, get, '', '<a:ReplyTo><a:Address>https://example.invalid/</a:Address></a:ReplyTo>'),
    envelope(resource, `${resource}/SetClock`, `<SetClock_INPUT xmlns="${cim}CIM_ComputerSystem"/>`),
    `<!DOCTYPE s:Envelope>${safe}`,
  ];
  for (const request of invalid) {
    assert.throws(() => checkSoapRequest(request, true), { code: 'validation' });
  }
});

test('高级 SOAP 读取动作只接受各自定义的字段', () => {
  const resource = `${intel}AMT_GeneralSettings`;
  const read = (method, fields) => envelope(resource, `${enumeration}/${method}`, `<${method} xmlns="${enumeration}">${fields}</${method}>`);
  for (const [method, fields] of [['Enumerate', ''], ['Pull', '<EnumerationContext>fixture</EnumerationContext><MaxElements>30</MaxElements>'],
    ['Release', '<EnumerationContext>fixture</EnumerationContext>']]) {
    assert.deepEqual(checkSoapRequest(read(method, fields)).operation, { object: 'AMT_GeneralSettings', method, write: false });
    assert.throws(() => checkSoapRequest(read(method, `${fields}<ExtraRecord/>`)), { code: 'validation' });
  }
  assert.throws(() => checkSoapRequest(read('Pull', '')), { code: 'validation' });
  assert.throws(() => checkSoapRequest(read('Release', '<EnumerationContext>fixture</EnumerationContext><MaxElements>1</MaxElements>')), { code: 'validation' });
});

test('固件危险写入策略检查方法和解析后的数据', () => {
  const forbidden = { code: 'destructive_operation' };
  for (const method of ['Unprovision', 'PartialUnprovision', 'ResetFlashWearOutProtection']) {
    assert.throws(() => checkDestructivePolicy('AMT_SetupAndConfigurationService', method), forbidden);
  }
  for (const name of ['SecureErase', 'PlatformErase', 'UefiBootNumberOfParams', 'ConfigurationDataReset', 'UserPasswordBypass']) {
    const field = { name, text: '1', attributes: [], children: [] };
    assert.throws(() => checkDestructivePolicy('AMT_BootSettingData', 'Put', [field]), forbidden);
    assert.doesNotThrow(() => checkDestructivePolicy('AMT_BootSettingData', 'Put', [{ ...field, text: '0' }]));
  }
  assert.doesNotThrow(() => checkSoapRequest(writeBoot('<UseSOL>true</UseSOL><BIOSSetup>true</BIOSSetup>')));
  assert.doesNotThrow(() => checkDestructivePolicy('AMT_SetupAndConfigurationService', 'GetUnprovisionBlockingComponents'));
});

test('原版客户端生成的合法读取和配置请求通过策略检查', () => {
  const samples = [];
  const context = {
    CreateWsmanComm: () => ({ PerformAjax: (source) => samples.push(source) }),
  };
  const original = readFileSync(new URL('../../web/amt-wsman-0.2.0.js', import.meta.url), 'latin1');
  runInNewContext(original, context, { timeout: 500 });
  const wsman = context.WsmanStackCreateService();
  const resource = `${intel}AMT_8021XProfile`;
  wsman.ExecGet(resource);
  wsman.ExecEnum(resource);
  wsman.ExecPull(resource, 'fixture');
  wsman.ExecPut(resource, { ElementName: 'Configured profile' });
  wsman.ExecSubscribe(`${cim}CIM_FilterCollection`, 'Push', 'http://example.invalid/', undefined, undefined, undefined,
    { InstanceID: 'Fixture' }, 'context', 'fixture', randomBytes(16).toString('hex'));
  wsman.ExecUnSubscribe(`${cim}CIM_FilterCollectionSubscription`);
  assert.deepEqual(samples.map((sample) => checkSoapRequest(sample).operation.method), ['Get', 'Enumerate', 'Pull', 'Put', 'Subscribe', 'Unsubscribe']);
});

test('高级审计分类只返回已知协议标识与固件操作结果', () => {
  const readResource = `${intel}AMT_AuditLog`;
  assert.deepEqual(checkSoapRequest(envelope(readResource, `${readResource}/ReadRecords`, `<ReadRecords_INPUT xmlns="${readResource}"/>`)).operation,
    { object: 'AMT_AuditLog', method: 'ReadRecords', write: false });
  const resource = `${cim}CIM_PowerManagementService`;
  const request = checkSoapRequest(envelope(resource, `${resource}/RequestPowerStateChange`, `<RequestPowerStateChange_INPUT xmlns="${resource}"/>`));
  assert.deepEqual(request.operation, { object: 'CIM_PowerManagementService', method: 'RequestPowerStateChange', write: true });
  const result = (returnValue) => Buffer.from(soapDocument('',
    `<r:RequestPowerStateChange_OUTPUT xmlns:r="${resource}"><r:ReturnValue>${returnValue}</r:ReturnValue></r:RequestPowerStateChange_OUTPUT>`));
  assert.equal(advancedOperationOutcome(request, { status: 200, body: result(0) }), 'succeeded');
  assert.equal(advancedOperationOutcome(request, { status: 200, body: result(1) }), 'failed');
  assert.equal(advancedOperationOutcome(request, { status: 200, body: result(4096) }), 'accepted');
  assert.equal(advancedOperationOutcome(request, { status: 200, body: Buffer.alloc(0) }), 'unknown');
  assert.equal(advancedOperationOutcome(request, { status: 504, body: Buffer.alloc(0) }), 'unknown');
  const settings = `${intel}AMT_GeneralSettings`;
  const put = checkSoapRequest(envelope(settings, `${transfer}/Put`, `<AMT_GeneralSettings xmlns="${settings}"/>`));
  const writeAck = Buffer.from(soapDocument('', `<PutResponse xmlns="${transfer}"/>`));
  const readAck = Buffer.from(soapDocument(`<a:Action>${transfer}/GetResponse</a:Action>`, `<AMT_GeneralSettings xmlns="${settings}"/>`));
  assert.equal(advancedOperationOutcome(put, { status: 200, body: writeAck }), 'succeeded');
  assert.equal(advancedOperationOutcome(put, { status: 200, body: readAck }), 'unknown');
  const extension = `${intel}AMT_ExampleExtension`;
  assert.deepEqual(checkSoapRequest(envelope(extension, `${extension}/ExampleMethod`, `<ExampleMethod_INPUT xmlns="${extension}"/>`)).operation,
    { object: 'WS-Man', method: 'Invoke', write: true });
});

test('高级存储命令只允许 AMT 固定目录下的文件，上传和续传有限额', () => {
  const parse = (storage) => parseAdvancedMessage(Buffer.from(JSON.stringify({ storage })), false).storage;
  assert.deepEqual(parse({ operation: 'list', segments: [] }), { operation: 'list', method: 'GET', path: '/amt-storage/' });
  assert.equal(parse({ operation: 'read', segments: ['index.htm'] }).path, '/amt-storage/index.htm');
  const segments = ['vendor', 'app', 'notes.txt'];
  const data = Buffer.alloc(7000, 42);
  assert.deepEqual(parse({ operation: 'write', segments, data: data.toString('base64'), append: true }), {
    operation: 'write', method: 'PUT', path: '/amt-storage/vendor/app/notes.txt?append=', body: data,
  });
  const invalid = [
    { operation: 'delete', segments: ['vendor', 'app'] },
    { operation: 'write', segments: ['logon.htm'], data: '' },
    { operation: 'read', segments: ['vendor', 'app', '..'] },
    { operation: 'list', segments: [], port: 1234 },
    { operation: 'read', segments: ['vendor', 'app', 'a/b'] },
    { operation: 'read', segments: ['vendor', 'app', 'a%2Fb'] },
    { operation: 'write', segments, data: Buffer.alloc(7001).toString('base64') },
    { operation: 'write', segments, data: 'AQ' },
  ];
  for (const request of invalid) assert.throws(() => parse(request), { code: 'validation' });
});

test('高级响应不能回显上游设备的本地认证密码', () => {
  const password = randomBytes(24).toString('hex');
  const passwords = new Set([password]);
  const encoded = [...password].map((byte) => `&#${byte.charCodeAt(0)};`).join('');
  assert.equal(containsPassword(Buffer.from(`<Device>${encoded}</Device>`), passwords, true), true);
  assert.equal(containsPassword(Buffer.from(`<Device>${password}</Device>`), passwords, true), true);
  assert.equal(containsPassword(Buffer.from(password), passwords, false), true);
  assert.equal(containsPassword(Buffer.from('<Device>AMT</Device>'), passwords, true), false);
});
