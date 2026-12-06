import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { chmod } from 'node:fs/promises';
import http from 'node:http';
import { isAbsolute } from 'node:path';
import { digestResponse, parseDigest } from '../server/amt/digest.mjs';
import { child, field, integer, ns, parseSoap, resourceUri, soapDocument, xmlText } from '../server/amt/soap.mjs';

const version = '12.0.94';
const realm = 'Fake Intel AMT';
const powers = { on: 2, off: 8, sleep: 4, hibernate: 7 };
const consentModes = { none: 0, kvm: 1, all: 0xFFFFFFFF };
const filePath = /^\/amt-storage\/(?:[a-z\d_-][a-z\d_.-]{0,10}\/){2}[a-z\d_-][a-z\d_.-]{0,10}$/i;

const platform = {
  AMT_GeneralSettings: {
    HostName: 'demo-workstation', DomainName: '', PingResponseEnabled: true, RmcpPingResponseEnabled: true,
  },
  AMT_RedirectionService: { ListenerEnabled: true, EnabledState: 32771 },
  CIM_KVMRedirectionSAP: { EnabledState: 2, RequestedState: 2 },
  IPS_HostBasedSetupService: { CurrentControlMode: 2 },
  IPS_PowerManagementService: { OSPowerSavingState: 2 },
  AMT_SetupAndConfigurationService: { ProvisioningState: 2, ProvisioningMode: 1 },
  AMT_BootCapabilities: { BIOSSetup: true, ForcePXEBoot: true },
  CIM_Chassis: { Model: 'AMT 演示工作站', Manufacturer: '演示设备', SerialNumber: 'DEMO-CHASSIS-01' },
  CIM_BIOSElement: { Manufacturer: '演示设备', SoftwareElementID: 'DEMO 1.0', ReleaseDate: { Datetime: '2025-01-13T00:00:00Z' } },
  CIM_Card: { Model: 'Demo Mainboard', Manufacturer: '演示设备', Tag: 'DEMO-BOARD' },
  CIM_ComputerSystemPackage: { PlatformGUID: '01234567-89AB-CDEF-0123-456789ABCDEF' },
  CIM_SoftwareIdentity: [{ InstanceID: 'AMT', VersionString: version }],
  CIM_Processor: [{ DeviceID: 'CPU 0', ElementName: 'Demo Processor', MaxClockSpeed: 3400, CPUStatus: 1 }],
  CIM_PhysicalMemory: [
    { BankLabel: 'DIMM A', Capacity: 8589934592, FormFactor: 9, MemoryType: 26 },
    { BankLabel: 'DIMM B', Capacity: 8589934592, FormFactor: 9, MemoryType: 26 },
  ],
  CIM_MediaAccessDevice: [{ DeviceID: 'Disk 0', ElementName: 'Demo SSD', MaxMediaSize: 512000000 }],
  AMT_EthernetPortSettings: [
    { InstanceID: 'Intel(r) AMT Ethernet Port Settings 0', DHCPEnabled: true, IPAddress: '192.0.2.20', MACAddress: '02-00-00-00-00-20', LinkIsUp: true },
    { InstanceID: 'Intel(r) AMT Ethernet Port Settings 1', DHCPEnabled: true, IPAddress: '0.0.0.0', MACAddress: '02-00-00-00-00-21', LinkIsUp: false },
  ],
};

function fields(object) {
  return Object.entries(object).map(([name, input]) => {
    const values = Array.isArray(input) ? input : [input];
    return values.map((item) => `<r:${name}>${typeof item === 'object' ? fields(item) : xmlText(item)}</r:${name}>`).join('');
  }).join('');
}

function instance(name, properties, resource = resourceUri(name)) {
  return `<r:${name} xmlns:r="${resource}">${fields(properties)}</r:${name}>`;
}

function sendSoap(response, body, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/soap+xml; charset=UTF-8' });
  response.end(soapDocument('', body));
}

function unsupported(response) {
  sendSoap(response,
    '<s:Fault><s:Code><s:Value>s:Sender</s:Value><s:Subcode><s:Value>w:InvalidResourceURI</s:Value></s:Subcode></s:Code>' +
    '<s:Reason><s:Text xml:lang="zh-CN">假设备没有这个资源。</s:Text></s:Reason></s:Fault>', 400);
}

function eventRecord(seconds, sensor, offset, severity, entity, eventData) {
  const record = Buffer.alloc(21);
  record.writeUInt32LE(seconds);
  record[5] = sensor;
  record[7] = offset;
  record[9] = severity;
  record[11] = entity;
  Buffer.from(eventData).copy(record, 13);
  return record.toString('base64');
}

function auditRecord(seconds, event, kind, username, ip) {
  const data = Buffer.alloc(5);
  data.writeUInt16BE(17);
  data.writeUInt16BE(event, 2);
  data[4] = kind;
  const user = Buffer.from(username, 'utf8');
  const address = Buffer.from(ip, 'ascii');
  const timestamp = Buffer.alloc(4);
  timestamp.writeUInt32BE(seconds);
  const initiator = kind === 0 ? Buffer.concat([Buffer.from([user.length]), user]) : Buffer.alloc(0);
  return Buffer.concat([data, initiator, timestamp, Buffer.from([ip ? 0 : 2, address.length]), address, Buffer.from([0])]).toString('base64');
}

function readBody(request, maximum) {
  return new Promise((resolve, reject) => {
    const buffers = [];
    let size = 0;
    request.once('error', reject);
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > maximum) {
        request.destroy();
        reject(new Error('请求超过大小限制。'));
      } else {
        buffers.push(chunk);
      }
    });
    request.once('end', () => resolve(Buffer.concat(buffers, size)));
  });
}

export async function startFakeAmt({
  socketPath, username, password, initialPowerState = 'on', powerDelayMs = 0, offSoftStaysOn = false,
  consentRequired = 'none', consentCode, omitClasses = [],
} = {}) {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || typeof username !== 'string' || !username || Buffer.byteLength(username) > 100 ||
    typeof password !== 'string' || !password || !Object.hasOwn(powers, initialPowerState) ||
    !Number.isInteger(powerDelayMs) || powerDelayMs < 0 || powerDelayMs > 30_000 || !Object.hasOwn(consentModes, consentRequired) ||
    (consentRequired !== 'none' && !/^\d{6}$/.test(consentCode))) {
    throw new Error('请设置本地套接字、假 AMT 凭据和有效的演示选项。');
  }
  let power = initialPowerState;
  let powerTimer;
  let requests = 0;
  let credentialChecks = 0;
  let optInState = 0;
  let boot = { InstanceID: 'Intel(r) AMT: Boot Setting Data', ElementName: 'Intel(r) AMT Boot Setting Data', BIOSSetup: false, UseIDER: false };
  let bootSource = false;
  let bootRole = false;
  const omitted = new Set(omitClasses);
  const nonces = new Map();
  const enumerations = new Map();
  const files = new Map();
  const now = Math.floor(Date.now() / 1000);
  const events = [
    eventRecord(now - 40, 15, 5, 2, 34, [0, 20]),
    eventRecord(now - 80, 192, 0, 2, 35, [170, 48, 0]),
    eventRecord(now - 100, 5, 0, 8, 23, []),
  ];
  const audits = [auditRecord(now - 130, 0, 2, '', ''), auditRecord(now - 80, 3, 0, username, '192.0.2.40')];

  function authorized(request, bytes) {
    const auth = parseDigest(request.headers.authorization);
    if (!auth || auth.username !== username || auth.realm !== realm || auth.uri !== request.url || auth.qop !== 'auth-int' ||
      auth.nc !== '00000001' || !/^[a-f\d]{32}$/i.test(auth.cnonce ?? '') || !/^[a-f\d]{32}$/i.test(auth.response ?? '')) return false;
    const expiresAt = nonces.get(auth.nonce);
    if (!expiresAt || expiresAt < performance.now()) return false;
    nonces.delete(auth.nonce);
    const response = digestResponse({ ...auth, username, password, algorithm: 'MD5', method: request.method, body: bytes });
    return timingSafeEqual(Buffer.from(auth.response, 'hex'), Buffer.from(response, 'hex'));
  }

  function challenge(response) {
    const nonce = randomBytes(18).toString('hex');
    while (nonces.size >= 256) nonces.delete(nonces.keys().next().value);
    nonces.set(nonce, performance.now() + 60_000);
    response.writeHead(401, { 'WWW-Authenticate': `Digest realm="${realm}", nonce="${nonce}", algorithm=MD5, qop="auth,auth-int"` });
    response.end();
  }

  function currentTransitions() {
    if (power === 'on') return [4, 5, 7, 8, 10, 12];
    if (power === 'sleep') return [2, 5];
    return [2];
  }

  function getInstance(name) {
    if (name === 'CIM_AssociatedPowerManagementService' || name === 'CIM_ServiceAvailableToElement') {
      return { PowerState: powers[power], AvailableRequestedPowerStates: currentTransitions() };
    }
    if (name === 'IPS_OptInService') return { OptInRequired: consentModes[consentRequired], OptInState: optInState };
    if (name === 'AMT_BootSettingData') return { ...boot, OptionsCleared: !bootRole };
    return Object.hasOwn(platform, name) ? platform[name] : null;
  }

  function applyPower(input) {
    const code = integer(field(input, 'PowerState'));
    if (!currentTransitions().includes(code)) return { ReturnValue: 4097 };
    if (code === 12 && offSoftStaysOn) return { ReturnValue: 0 };
    const next = ({ 4: 'sleep', 7: 'hibernate', 8: 'off', 12: 'off' })[code] ?? 'on';
    const update = () => {
      power = next;
      if (code === 2 || code === 5 || code === 10) {
        boot = { ...boot, BIOSSetup: false, UseIDER: false };
        bootSource = bootRole = false;
      }
      const auditEvent = ({ 2: 0, 5: 2, 10: 3, 12: 5, 4: 7, 7: 8 })[code] ?? 1;
      audits.push(auditRecord(Math.floor(Date.now() / 1000), auditEvent, 0, username, '192.0.2.40'));
      if (audits.length > 64) audits.shift();
    };
    clearTimeout(powerTimer);
    if (powerDelayMs) powerTimer = setTimeout(update, powerDelayMs);
    else update();
    return { ReturnValue: 0 };
  }

  function getEvents(input) {
    const index = (integer(field(input, 'IterationIdentifier')) ?? 0) - 1;
    if (index < 0 || index >= events.length) return { ReturnValue: 3 };
    const next = index + 2;
    return { ReturnValue: 0, RecordArray: events.slice(index, next), IterationIdentifier: next + 1, NoMoreRecords: next >= events.length };
  }

  function getAudits(input) {
    const index = (integer(field(input, 'StartIndex')) ?? 0) - 1;
    if (index < 0 || index >= audits.length) return { ReturnValue: 35 };
    const items = audits.slice(index, index + 1);
    return { ReturnValue: 0, RecordsReturned: items.length, TotalRecordCount: audits.length, EventRecords: items };
  }

  const methods = new Map([
    ['AMT_TimeSynchronizationService/GetLowAccuracyTimeSynch', () => ({ ReturnValue: 0, Ta0: Math.floor(Date.now() / 1000) })],
    ['AMT_MessageLog/PositionToFirstRecord', () => ({ ReturnValue: 0, IterationIdentifier: 1 })],
    ['AMT_MessageLog/GetRecords', getEvents],
    ['AMT_AuditLog/ReadRecords', getAudits],
    ['CIM_PowerManagementService/RequestPowerStateChange', applyPower],
    ['CIM_BootConfigSetting/ChangeBootOrder', (input) => {
      const source = child(input, 'Source');
      const ref = child(source, 'ReferenceParameters', ns.address);
      const selector = child(child(ref, 'SelectorSet', ns.wsman), 'Selector', ns.wsman);
      if (source && selector?.text !== 'Intel(r) AMT: Force PXE Boot') return { ReturnValue: 5 };
      bootSource = Boolean(source);
      return { ReturnValue: 0 };
    }],
    ['CIM_BootService/SetBootConfigRole', (input) => {
      if (field(input, 'Role') !== '1' || (bootSource && boot.UseIDER)) return { ReturnValue: 5 };
      bootRole = true;
      return { ReturnValue: 0 };
    }],
    ['IPS_OptInService/StartOptIn', () => {
      if (consentRequired === 'none') return { ReturnValue: 1 };
      optInState = 2;
      return { ReturnValue: 0 };
    }],
    ['IPS_OptInService/SendOptInCode', (input) => {
      if (optInState !== 2 || field(input, 'OptInCode') !== consentCode) return { ReturnValue: 1 };
      optInState = 3;
      return { ReturnValue: 0 };
    }],
    ['IPS_OptInService/CancelOptIn', () => {
      optInState = 0;
      return { ReturnValue: 0 };
    }],
  ]);

  function enumeration(response, name, method, input) {
    if (method === 'Enumerate') {
      const resources = getInstance(name);
      if (!resources) return unsupported(response);
      while (enumerations.size >= 128) enumerations.delete(enumerations.keys().next().value);
      const cursor = randomBytes(12).toString('hex');
      enumerations.set(cursor, { name, items: Array.isArray(resources) ? [...resources] : [resources] });
      return sendSoap(response, `<n:EnumerateResponse><n:EnumerationContext>${cursor}</n:EnumerationContext></n:EnumerateResponse>`);
    }
    const cursor = field(input, 'EnumerationContext');
    const list = enumerations.get(cursor);
    if (!list || list.name !== name) return unsupported(response);
    enumerations.delete(cursor);
    if (method === 'Release') return sendSoap(response, '<n:ReleaseResponse/>');

    const itemName = name === 'CIM_ServiceAvailableToElement' ? 'CIM_AssociatedPowerManagementService' : name;
    const item = instance(itemName, list.items.shift());
    const next = list.items.length ? randomBytes(12).toString('hex') : null;
    if (next) enumerations.set(next, list);
    const more = next ? `<n:EnumerationContext>${next}</n:EnumerationContext>` : '<n:EndOfSequence/>';
    return sendSoap(response, `<n:PullResponse>${more}<n:Items>${item}</n:Items></n:PullResponse>`);
  }

  function wsman(response, bytes) {
    const { header, body } = parseSoap(bytes);
    const resource = field(header, 'ResourceURI');
    const action = field(header, 'Action');
    const name = resource?.split('/').at(-1);
    if (!name || omitted.has(name) || !/^(CIM|AMT|IPS)_[\w]+$/.test(name) || resource !== resourceUri(name)) return unsupported(response);
    if (action === `${ns.transfer}/Get`) {
      const properties = getInstance(name);
      return properties && !Array.isArray(properties) ? sendSoap(response, instance(name, properties)) : unsupported(response);
    }
    if (action === `${ns.transfer}/Put` && name === 'AMT_BootSettingData') {
      const input = child(body, name, resource);
      if (!input || ['ConfigurationDataReset', 'PlatformErase', 'ReflashBIOS', 'SecureErase', 'UserPasswordBypass'].some((key) => ['1', 'true'].includes(field(input, key)))) return unsupported(response);
      boot = { ...boot, BIOSSetup: field(input, 'BIOSSetup') === 'true', UseIDER: field(input, 'UseIDER') === 'true' };
      return sendSoap(response, instance(name, boot));
    }
    for (const method of ['Enumerate', 'Pull', 'Release']) {
      if (action === `${ns.enumeration}/${method}`) return enumeration(response, name, method, child(body, method, ns.enumeration));
    }
    if (action?.startsWith(`${resource}/`)) {
      const method = action.slice(resource.length + 1);
      const execute = methods.get(`${name}/${method}`);
      const input = child(body, `${method}_INPUT`, resource);
      if (execute && input) return sendSoap(response, instance(`${method}_OUTPUT`, execute(input), resource));
    }
    return unsupported(response);
  }

  function storage(request, response, bytes) {
    const method = request.method;
    const url = request.url;
    if (method === 'GET' && url === '/amt-storage/') {
      const content = [...files].map(([path, data]) => {
        const [vendor, app, name] = path.slice('/amt-storage/'.length).split('/');
        return { vendor, app, name, size: data.length };
      });
      response.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' });
      return response.end(JSON.stringify({ content }));
    }
    const path = method === 'PUT' ? url.replace(/\?append=$/, '') : url;
    if (!filePath.test(path)) return response.writeHead(404).end();
    const existing = files.get(path);
    if (method === 'GET') return response.writeHead(existing ? 200 : 404).end(existing);
    if (method === 'DELETE') return response.writeHead(files.delete(path) ? 200 : 404).end();
    if (method !== 'PUT' || bytes.length > 7000 || (!existing && files.size >= 32)) return response.writeHead(413).end();
    const data = url.endsWith('?append=') && existing ? Buffer.concat([existing, bytes]) : bytes;
    if (data.length > 64 * 1024) return response.writeHead(413).end();
    files.set(path, data);
    return response.writeHead(200).end();
  }

  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (request, response) => {
    try {
      response.setHeader('Server', `Intel(R) Active Management Technology ${version}`);
      const managed = request.method === 'POST' && request.url === '/wsman';
      const stored = request.url?.startsWith('/amt-storage/');
      if (!managed && !stored) return response.writeHead(404).end();
      requests++;
      const bytes = await readBody(request, 2 * 1024 * 1024);
      if (request.headers.authorization) credentialChecks++;
      if (!authorized(request, bytes)) return challenge(response);
      return managed ? wsman(response, bytes) : storage(request, response, bytes);
    } catch {
      if (!response.headersSent && !response.destroyed) return unsupported(response);
      response.destroy();
    }
  });
  server.on('clientError', (_error, socket) => socket.destroy());

  let closer;
  const close = () => {
    clearTimeout(powerTimer);
    closer ??= new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    return closer;
  };
  server.listen(socketPath);
  await once(server, 'listening');
  try {
    await chmod(socketPath, 0o600);
  } catch (error) {
    await close();
    throw error;
  }
  return {
    socketPath,
    close,
    stats: () => ({ requests, credentialChecks }),
    setPassword(value) {
      if (typeof value !== 'string' || !value) throw new TypeError('请设置假 AMT 凭据。');
      password = value;
    },
  };
}
