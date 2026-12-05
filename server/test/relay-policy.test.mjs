import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { checkSoapRequest, containsPassword, parseAdvancedMessage } from '../relay/advanced.mjs';

const addressing = 'http://schemas.xmlsoap.org/ws/2004/08/addressing';
const transfer = 'http://schemas.xmlsoap.org/ws/2004/09/transfer';
const intel = 'http://intel.com/wbem/wscim/1/amt-schema/1/';
const cim = 'http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/';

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

test('高级 SOAP 默认拦截取消配置和擦除设置，允许普通启动项和显式清除擦除标志', () => {
  const resource = `${intel}AMT_SetupAndConfigurationService`;
  const boot = `${cim}CIM_BootConfigSetting`;
  const forbidden = [
    envelope(resource, `${resource}/Unprovision`, `<Unprovision_INPUT xmlns="${resource}"/>`),
    envelope(resource, `${resource}/PartialUnprovision`, `<PartialUnprovision_INPUT xmlns="${resource}"/>`),
    writeBoot('<SecureErase>&#49;</SecureErase>'),
    writeBoot('<PlatformErase><![CDATA[true]]></PlatformErase>'),
    writeBoot('<UefiBootNumberOfParams>3</UefiBootNumberOfParams>'),
    writeBoot('<ConfigurationDataReset>true</ConfigurationDataReset>'),
    envelope(boot, `${boot}/ChangeBootOrder`, `<ChangeBootOrder_INPUT xmlns="${boot}"><Source><w:Selector Name="InstanceID">Remote Platform Erase</w:Selector></Source></ChangeBootOrder_INPUT>`),
  ];
  for (const request of forbidden) {
    assert.throws(() => checkSoapRequest(request), { code: 'destructive_operation' });
    assert.doesNotThrow(() => checkSoapRequest(request, true));
  }
  assert.doesNotThrow(() => checkSoapRequest(writeBoot('<UseSOL>true</UseSOL><SecureErase>false</SecureErase><PlatformErase>0</PlatformErase>')));
  assert.doesNotThrow(() => checkSoapRequest(envelope(resource, `${resource}/GetUnprovisionBlockingComponents`,
    `<GetUnprovisionBlockingComponents_INPUT xmlns="${resource}"/>`)));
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
