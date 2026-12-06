import { SaxesParser } from 'saxes';
import { requiresBootSafetyCheck } from '../amt/power.mjs';
import { child, children, field, integer, parseSoap as parseSoapReply, value } from '../amt/soap.mjs';

const SOAP = 'http://www.w3.org/2003/05/soap-envelope';
const ADDRESSING = 'http://schemas.xmlsoap.org/ws/2004/08/addressing';
const WSMAN = 'http://schemas.dmtf.org/wbem/wsman/1/wsman.xsd';
const TRANSFER = 'http://schemas.xmlsoap.org/ws/2004/09/transfer';
const ENUMERATION = 'http://schemas.xmlsoap.org/ws/2004/09/enumeration';
const EVENTING = 'http://schemas.xmlsoap.org/ws/2004/08/eventing';
const TRUST = 'http://schemas.xmlsoap.org/ws/2005/02/trust';
const SECURITY = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd';
const USERNAME_TOKEN = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0';
const XMLNS = 'http://www.w3.org/2000/xmlns/';
const XSI = 'http://www.w3.org/2001/XMLSchema-instance';
const CLASS_URI = /^(?:http:\/\/intel\.com\/wbem\/wscim\/1\/(?:amt-schema\/1\/AMT_|ips-schema\/1\/IPS_)|http:\/\/schemas\.dmtf\.org\/wbem\/wscim\/1\/cim-schema\/2\/CIM_)[A-Za-z0-9][A-Za-z0-9_]{0,127}$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const duration = /^PT\d{1,5}(?:\.\d{1,3})?S$/;

const operations = new Map([
  [`${TRANSFER}/Get`, { method: 'Get', write: false }],
  [`${TRANSFER}/Put`, { method: 'Put', write: true, representation: true }],
  [`${TRANSFER}/Create`, { method: 'Create', write: true, representation: true }],
  [`${TRANSFER}/Delete`, { method: 'Delete', write: true }],
  [`${ENUMERATION}/Enumerate`, { method: 'Enumerate', write: false, namespace: ENUMERATION }],
  [`${ENUMERATION}/Pull`, { method: 'Pull', write: false, namespace: ENUMERATION }],
  [`${ENUMERATION}/Release`, { method: 'Release', write: false, namespace: ENUMERATION }],
  [`${EVENTING}/Subscribe`, { method: 'Subscribe', write: true, namespace: EVENTING }],
  [`${EVENTING}/Unsubscribe`, { method: 'Unsubscribe', write: true, namespace: EVENTING }],
  [`${EVENTING}/Renew`, { method: 'Renew', write: true, namespace: EVENTING }],
]);

const eraseName = /(?:unprovision|deprovision|unconfigure|secureerase|platformerase|securewipe|platformwipe|factoryreset|reset(?:to)?factory|restorefactory|configurationdatareset|reflashbios|rsepassword|userpasswordbypass|resetflashwearoutprotection)/;
const normalize = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
const headerFields = new Map([
  ['Action', ADDRESSING], ['To', ADDRESSING], ['MessageID', ADDRESSING], ['ReplyTo', ADDRESSING],
  ['ResourceURI', WSMAN], ['OperationTimeout', WSMAN], ['SelectorSet', WSMAN], ['MaxEnvelopeSize', WSMAN],
  ['IssuedTokens', TRUST],
]);

// 只有已知的读取方法免记写操作；未知方法保守地计为写操作。
const readMethods = new Map([
  ['AMT_AgentPresenceWatchdogAction', new Set(['GetActionEac'])],
  ['AMT_AuditLog', new Set(['ReadRecords'])],
  ['AMT_AuthorizationService', new Set(['EnumerateUserAclEntries', 'GetUserAclEntryEx', 'GetAdminAclEntry',
    'GetAdminAclEntryStatus', 'GetAdminNetAclEntryStatus', 'GetAclEnabledState'])],
  ['AMT_EndpointAccessControlService', new Set(['GetPosture', 'GetPostureHash', 'GetEacOptions'])],
  ['AMT_GeneralSettings', new Set(['AMTAuthenticate'])],
  ['AMT_KerberosSettingData', new Set(['GetCredentialCacheState'])],
  ['AMT_MessageLog', new Set(['CancelIteration', 'GetRecord', 'GetRecords', 'PositionAtRecord', 'PositionToFirstRecord'])],
  ['AMT_SetupAndConfigurationService', new Set(['GetProvisioningAuditRecord', 'GetProvisioningAuditRecordV2', 'GetUuid', 'GetUnprovisionBlockingComponents'])],
  ['AMT_SystemDefensePolicy', new Set(['GetTimeout'])],
  ['AMT_TimeSynchronizationService', new Set(['GetLowAccuracyTimeSynch'])],
  ['CIM_Card', new Set(['IsCompatible'])],
  ['CIM_Chassis', new Set(['IsCompatible'])],
  ['CIM_PhysicalFrame', new Set(['IsCompatible'])],
  ['CIM_PhysicalPackage', new Set(['IsCompatible'])],
  ['IPS_KVMRedirectionSettingData', new Set(['DataChannelRead'])],
]);

// 审计只使用原版面板已知的协议标识，对其他固件扩展使用固定标签。
const auditObjects = new Set(`
  AMT_8021XProfile AMT_AgentPresenceWatchdog AMT_AgentPresenceWatchdogAction AMT_AgentPresenceWatchdogVA
  AMT_AlarmClockService AMT_AssetTableService AMT_AuditLog AMT_AuditPolicyRule AMT_AuthorizationService
  AMT_BootCapabilities AMT_BootSettingData AMT_EndpointAccessControlService AMT_EnvironmentDetectionSettingData
  AMT_EthernetPortSettings AMT_EventManagerService AMT_EventSubscriber AMT_GeneralSettings AMT_Hdr8021Filter
  AMT_HeuristicPacketFilterSettings AMT_HeuristicPacketFilterStatistics AMT_IPHeadersFilter AMT_KerberosSettingData
  AMT_ManagementPresenceRemoteSAP AMT_MessageLog AMT_NetworkPortSystemDefensePolicy AMT_PublicKeyCertificate
  AMT_PublicKeyManagementService AMT_PublicPrivateKeyPair AMT_RedirectionService AMT_RemoteAccessPolicyRule
  AMT_RemoteAccessService AMT_SetupAndConfigurationService AMT_SystemDefensePolicy AMT_SystemDefenseService
  AMT_SystemPowerScheme AMT_TLSCredentialContext AMT_TLSProtocolEndpoint AMT_TLSSettingData
  AMT_ThirdPartyDataStorageAdministrationService AMT_ThirdPartyDataStorageService AMT_TimeSynchronizationService
  AMT_UserInitiatedConnectionService AMT_WebUIService AMT_WiFiPortConfigurationService
  CIM_Account CIM_AccountManagementService CIM_AssociatedPowerManagementService CIM_BootConfigSetting CIM_BootService
  CIM_BootSettingData CIM_BootSourceSetting CIM_Card CIM_Chassis CIM_ComputerSystem CIM_ElementSettingData CIM_Fan
  CIM_FilterCollection CIM_FilterCollectionSubscription CIM_IEEE8021xSettings CIM_KVMRedirectionSAP CIM_ListenerDestination
  CIM_MediaAccessDevice CIM_PhysicalFrame CIM_PhysicalPackage CIM_PowerManagementService CIM_PowerSupply CIM_Processor
  CIM_RecordLog CIM_RedirectionService CIM_Sensor CIM_StatisticalData CIM_Watchdog CIM_WiFiEndpointSettings CIM_WiFiPort
  IPS_AlarmClockOccurrence IPS_HostBasedSetupService IPS_HTTPProxyAccessPoint IPS_HTTPProxyService IPS_IPv6PortSettings
  IPS_KVMRedirectionSettingData IPS_OptInService IPS_PowerManagementService IPS_ProvisioningRecordLog
  IPS_ScreenConfigurationService IPS_SecIOService IPS_WatchDogAction
`.trim().split(/\s+/));
const auditMethods = new Set(`
  AddAction AddCRL AddCertificate AddKey AddMpServer AddNextCertInChain AddProxyAccessPoint AddRemoteAccessPolicyRule
  AddTrustedRootCertificate AddUserAclEntryEx AddWiFiSettings AdminSetup AssertPresence AssertShutdown CancelOptIn
  ChangeBootOrder ClearLog CloseRemoteAccessConnection CommitChanges ConnectorPower CreateAccount DataChannelWrite
  DeleteAllActions DeleteAllITProfiles DeleteAllUserProfiles DisableClientControlMode EnableDevice EnableVpnRouting
  ExportAuditLogSignature ExtendProvisioningPeriod FreezeLog GenerateKeyPair GeneratePKCS10Request GeneratePKCS10RequestEx
  KeepAlive LockMedia OnlineDevice PartialUnprovision QuiesceDevice RegisterAgent RemoveUserAclEntry
  RequestOSPowerSavingStateChange RequestPowerStateChange RequestStateChange Reset ResetCRLList ResetFlashWearOutProtection
  ResetSelectedStats RestoreProperties SaveProperties SendOptInCode SetAclEnabledState SetAdminAclEntryEx SetAuditLock
  SetAuditPolicy SetAuditPolicyBulk SetBootConfigRole SetCredentialCacheState SetEacOptions SetHighAccuracyTimeSynch
  SetLinkPreference SetMEBxPassword SetPowerScheme SetPowerState SetSessionState SetSigningKeyMaterial SetSpeed
  SetSystemDefensePolicy SetTLSPSK SetTimeout Setup StartOptIn StartService StopService TerminateSession Unprovision
  UpdatePostureState UpdateStatistics UpdateUserAclEntryEx UpdateWiFiSettings UpgradeClientToAdmin
`.trim().split(/\s+/));

export class AdvancedRequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function malformed() {
  throw new AdvancedRequestError(400, 'validation');
}

function prohibited() {
  throw new AdvancedRequestError(403, 'destructive_operation');
}

function parseSoap(source) {
  const nodes = [];
  const stack = [];
  const parser = new SaxesParser({ xmlns: true });
  parser.on('error', malformed);
  parser.on('doctype', malformed);
  parser.on('processinginstruction', malformed);
  parser.on('xmldecl', ({ encoding, version }) => {
    if (version !== '1.0' || (encoding && encoding.toLowerCase() !== 'utf-8')) malformed();
  });
  parser.on('opentag', (tag) => {
    if (stack.length >= 32 || nodes.length >= 12000 || tag.uri === 'http://www.w3.org/2001/XInclude' || tag.attributes['xml:base']) {
      malformed();
    }
    const attributes = Object.values(tag.attributes).filter(({ uri }) => uri !== XMLNS);
    const node = { uri: tag.uri, name: tag.local, text: '', children: [], attributes };
    stack.at(-1)?.children.push(node);
    nodes.push(node);
    stack.push(node);
  });
  parser.on('closetag', () => stack.pop());
  function append(value) {
    const node = stack.at(-1);
    if (node) node.text += value;
  }
  parser.on('text', append);
  parser.on('cdata', append);
  parser.write(source).close();
  return nodes;
}

function onlyChild(parent, name, uri, optional = false) {
  const matches = parent.children.filter((node) => node.name === name);
  if (optional && matches.length === 0) return null;
  if (matches.length !== 1 || matches[0].uri !== uri) malformed();
  return matches[0];
}

function scalar(node, allowEmpty = false) {
  const value = node.text.trim();
  if (node.children.length || (!value && !allowEmpty)) malformed();
  return value;
}

function sameNode(node, uri, name) {
  return node?.uri === uri && node.name === name;
}

function exactChildren(node, fields) {
  if (node.text.trim()) malformed();
  const seen = new Set();
  for (const part of node.children) {
    if (seen.has(part.name) || fields.get(part.name) !== part.uri) malformed();
    seen.add(part.name);
  }
}

function attribute(node, name) {
  return node.attributes.find((entry) => entry.uri === '' && entry.local === name)?.value;
}

function checkSelectors(node) {
  if (node.text.trim()) malformed();
  const keys = new Set();
  for (const item of node.children) {
    const name = attribute(item, 'Name');
    if (!sameNode(item, WSMAN, 'Selector') || item.attributes.length !== 1 || !IDENTIFIER.test(name ?? '') || keys.has(name)) malformed();
    keys.add(name);
    if (item.children.length === 0) continue;
    const [reference] = item.children;
    if (item.text.trim() || item.children.length !== 1 || !sameNode(reference, ADDRESSING, 'EndpointReference')) malformed();
    checkEndpointReference(reference);
  }
}

const endpointFields = new Map([['Address', ADDRESSING], ['ReferenceParameters', ADDRESSING]]);
const referenceFields = new Map([['ResourceURI', WSMAN], ['SelectorSet', WSMAN]]);

function checkEndpointReference(node) {
  exactChildren(node, endpointFields);
  const address = onlyChild(node, 'Address', ADDRESSING);
  const location = scalar(address, true);
  const references = onlyChild(node, 'ReferenceParameters', ADDRESSING);
  if (address.attributes.length || references.attributes.length) malformed();
  // 地址是固件对象引用，HTTP 目标依然由服务端按设备号选择。
  if (location && !['/wsman', ADDRESSING, `${ADDRESSING}/role/anonymous`].includes(location) && !/^https?:\/\/[^\s]+\/wsman$/.test(location)) malformed();
  exactChildren(references, referenceFields);
  const resource = onlyChild(references, 'ResourceURI', WSMAN);
  if (resource.attributes.length || !CLASS_URI.test(scalar(resource))) malformed();
  const selectors = onlyChild(references, 'SelectorSet', WSMAN, true);
  if (selectors) {
    if (selectors.attributes.length) malformed();
    checkSelectors(selectors);
  }
}

function checkClassPayload(node, resource) {
  if (node.text.trim() || node.attributes.length) malformed();
  for (const property of node.children) {
    if (property.uri !== resource) malformed();
    checkClassProperty(property);
  }
}

function checkClassProperty(property) {
  if (!IDENTIFIER.test(property.name) || property.attributes.some(({ uri, local }) => uri !== XSI || !['type', 'nil'].includes(local))) malformed();
  if (!property.children.length) return;
  if (property.text.trim()) malformed();
  if (property.children.some((part) => part.uri === ADDRESSING)) {
    checkEndpointReference(property);
    return;
  }
  // Wi-Fi 等方法的输入可以包含另一种固件类的内嵌实例。
  for (const part of property.children) {
    if (!CLASS_URI.test(part.uri)) malformed();
    checkClassProperty(part);
  }
}

const enumerationFields = new Map([
  ['Enumerate', new Map([['Expires', ENUMERATION], ['OptimizeEnumeration', WSMAN], ['MaxElements', WSMAN]])],
  ['Pull', new Map([['EnumerationContext', ENUMERATION], ['MaxTime', ENUMERATION], ['MaxElements', ENUMERATION], ['MaxCharacters', ENUMERATION]])],
  ['Release', new Map([['EnumerationContext', ENUMERATION]])],
]);

function checkEnumeration(node, method) {
  exactChildren(node, enumerationFields.get(method));
  if (method !== 'Enumerate') onlyChild(node, 'EnumerationContext', ENUMERATION);
  for (const field of node.children) {
    if (field.attributes.length) malformed();
    const value = scalar(field, field.name === 'OptimizeEnumeration');
    if (field.name === 'EnumerationContext' && value.length > 4096) malformed();
    if (field.name === 'OptimizeEnumeration' && value !== '') malformed();
    if (['MaxElements', 'MaxCharacters'].includes(field.name) && !(integer(value) > 0)) malformed();
    if (['Expires', 'MaxTime'].includes(field.name) && !duration.test(value)) malformed();
  }
}

function checkIssuedTokens(node) {
  const response = onlyChild(node, 'RequestSecurityTokenResponse', TRUST);
  const type = onlyChild(response, 'TokenType', TRUST);
  const security = onlyChild(response, 'RequestedSecurityToken', TRUST);
  const token = onlyChild(security, 'UsernameToken', SECURITY);
  for (const [part, count] of [[node, 1], [response, 2], [security, 1], [token, 2]]) {
    if (part.text.trim() || part.children.length !== count || part.attributes.length) malformed();
  }
  if (type.attributes.length || scalar(type) !== `${USERNAME_TOKEN}#UsernameToken`) malformed();
  const username = onlyChild(token, 'Username', SECURITY);
  const password = onlyChild(token, 'Password', SECURITY);
  if (username.attributes.length || password.attributes.length !== 1 || attribute(password, 'Type') !== `${SECURITY}#PasswordText`) malformed();
  scalar(username);
  scalar(password);
}

const deliveryModes = new Set([`${EVENTING}/DeliveryModes/Push`, 'http://schemas.dmtf.org/wbem/wsman/1/wsman/PushWithAck']);

function checkEventRequest(node, method) {
  if (method === 'Unsubscribe') {
    if (node.children.length) malformed();
    return;
  }
  if (method === 'Renew') {
    if (node.children.length !== 1) malformed();
    const expiration = onlyChild(node, 'Expires', EVENTING);
    if (expiration.attributes.length || !duration.test(scalar(expiration))) malformed();
    return;
  }
  exactChildren(node, new Map([['Delivery', EVENTING]]));
  const delivery = onlyChild(node, 'Delivery', EVENTING);
  exactChildren(delivery, new Map([['NotifyTo', EVENTING], ['Auth', WSMAN]]));
  if (delivery.attributes.length !== 1 || !deliveryModes.has(attribute(delivery, 'Mode'))) malformed();
  const target = onlyChild(delivery, 'NotifyTo', EVENTING);
  exactChildren(target, endpointFields);
  const address = onlyChild(target, 'Address', ADDRESSING);
  if (target.attributes.length || address.attributes.length || !/^https?:\/\/[^\s]+$/.test(scalar(address))) malformed();
  const opaque = onlyChild(target, 'ReferenceParameters', ADDRESSING, true);
  if (opaque) {
    const arg = onlyChild(opaque, 'arg', 'http://x.com');
    if (opaque.text.trim() || opaque.attributes.length || opaque.children.length !== 1 || arg.attributes.length) malformed();
    scalar(arg, true);
  }
  const auth = onlyChild(delivery, 'Auth', WSMAN, true);
  if (auth && (auth.attributes.length !== 1 || attribute(auth, 'Profile') !== 'http://schemas.dmtf.org/wbem/wsman/1/wsman/secprofile/http/digest' || scalar(auth, true))) malformed();
}

function checkHeader(header, action) {
  exactChildren(header, headerFields);
  for (const part of header.children) {
    if (part.attributes.some(({ uri, local, value }) => (uri !== '' && uri !== SOAP) ||
      local !== 'mustUnderstand' || !/^(?:true|false|0|1)$/.test(value))) malformed();
  }
  const reply = onlyChild(header, 'ReplyTo', ADDRESSING, true);
  if (reply) {
    exactChildren(reply, new Map([['Address', ADDRESSING]]));
    const address = onlyChild(reply, 'Address', ADDRESSING);
    if (address.attributes.length || scalar(address) !== `${ADDRESSING}/role/anonymous`) malformed();
  }
  const message = onlyChild(header, 'MessageID', ADDRESSING, true);
  if (message && scalar(message).length > 256) malformed();
  const timeout = onlyChild(header, 'OperationTimeout', WSMAN, true);
  if (timeout && !duration.test(scalar(timeout))) malformed();
  const maximum = onlyChild(header, 'MaxEnvelopeSize', WSMAN, true);
  if (maximum && !(integer(scalar(maximum)) > 0)) malformed();
  const selectors = onlyChild(header, 'SelectorSet', WSMAN, true);
  if (selectors) checkSelectors(selectors);
  const tokens = onlyChild(header, 'IssuedTokens', TRUST, true);
  if (tokens) {
    if (action !== `${EVENTING}/Subscribe`) malformed();
    checkIssuedTokens(tokens);
  }
}

export function checkDestructivePolicy(className, method, nodes = []) {
  const readProvisioningStatus = className === 'AMT_SetupAndConfigurationService' && method === 'GetUnprovisionBlockingComponents';
  if (!readProvisioningStatus && eraseName.test(normalize(method))) prohibited();
  if (eraseName.test(normalize(className))) prohibited();
  for (const node of nodes) {
    const nodeName = normalize(node.name);
    const name = nodeName === 'selector' ? normalize(attribute(node, 'Name') ?? '') : nodeName;
    const value = node.text.trim();
    const hasProperties = node.children.length || node.attributes.some(({ local }) => nodeName !== 'selector' || local !== 'Name');
    if (name === 'rsepassword' || name === 'uefibootparametersarray') {
      if (hasProperties || value) prohibited();
    } else if (eraseName.test(name) || name === 'uefibootnumberofparams') {
      if (readProvisioningStatus && name === 'getunprovisionblockingcomponentsinput') continue;
      if (hasProperties || !/^(?:false|0)$/i.test(value)) prohibited();
    } else if (/boot/i.test(className) && /^(?:selector|bootsource|bootoption|instanceid)$/.test(nodeName)) {
      if (eraseName.test(normalize(value))) prohibited();
    }
  }
}

function powerInput(payload, name) {
  const fieldName = name.toLowerCase();
  const matching = payload.children.filter((property) => property.name.toLowerCase() === fieldName);
  const [property] = matching;
  if (matching.length !== 1 || property.name !== name || property.children.length || property.attributes.length) return null;
  return integer(property.text.trim());
}

function checksBootSettings(className, method, payload) {
  const action = method.toLowerCase();
  const resource = className.toLowerCase();
  if (action === 'requestpowerstatechange') {
    return resource !== 'cim_powermanagementservice' || requiresBootSafetyCheck(powerInput(payload, 'PowerState'));
  }
  if (action === 'requestospowersavingstatechange') {
    return resource !== 'ips_powermanagementservice' || powerInput(payload, 'OSPowerSavingState') !== 3;
  }
  return (resource === 'cim_computersystem' && action === 'requeststatechange') ||
    (resource === 'cim_bootservice' && action === 'setbootconfigrole');
}

export function checkSoapRequest(source, allowDestructiveOperations = false) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 2 * 1024 * 1024) malformed();
  const nodes = parseSoap(source);
  const envelope = nodes[0];
  if (!sameNode(envelope, SOAP, 'Envelope') || envelope.text.trim() || envelope.attributes.length || envelope.children.length !== 2) malformed();
  const [header, body] = envelope.children;
  if (!sameNode(header, SOAP, 'Header') || !sameNode(body, SOAP, 'Body') || header.attributes.length || body.attributes.length || body.text.trim()) malformed();
  if (scalar(onlyChild(header, 'To', ADDRESSING)) !== '/wsman') malformed();
  const resource = scalar(onlyChild(header, 'ResourceURI', WSMAN));
  if (!CLASS_URI.test(resource)) malformed();
  const className = resource.slice(resource.lastIndexOf('/') + 1);
  const action = scalar(onlyChild(header, 'Action', ADDRESSING));
  checkHeader(header, action);
  let operation = operations.get(action);
  let custom = false;
  if (!operation) {
    const method = action.slice(resource.length + 1);
    if (action !== `${resource}/${method}` || !/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(method)) malformed();
    custom = true;
    operation = { method, write: !readMethods.get(className)?.has(method), namespace: resource };
  }
  const requestName = operation.representation ? className : custom ? `${operation.method}_INPUT` : operation.namespace && operation.method;
  const requestNamespace = operation.representation ? resource : operation.namespace;
  if (requestName ? (body.children.length !== 1 || !sameNode(body.children[0], requestNamespace, requestName)) : body.children.length !== 0) {
    malformed();
  }
  if (requestName) {
    const payload = body.children[0];
    if (payload.text.trim() || payload.attributes.length) malformed();
    if (requestNamespace === ENUMERATION) checkEnumeration(payload, operation.method);
    else if (requestNamespace === EVENTING) checkEventRequest(payload, operation.method);
    else checkClassPayload(payload, resource);
  }
  if (!allowDestructiveOperations) checkDestructivePolicy(className, operation.method, nodes);
  const read = readMethods.get(className)?.has(operation.method);
  const object = auditObjects.has(className) ? className : 'WS-Man';
  const method = !custom || read || (object !== 'WS-Man' && auditMethods.has(operation.method)) ? operation.method : 'Invoke';
  const bootCheck = !allowDestructiveOperations && custom && checksBootSettings(className, operation.method, body.children[0]);
  return { operation: { object, method, write: operation.write }, bootCheck,
    replyElement: custom ? `${operation.method}_OUTPUT` : null, replyNamespace: resource };
}

function parseStorageRequest(storage) {
  if (!storage || typeof storage !== 'object' || Array.isArray(storage)) malformed();
  const { operation, segments, append, data } = storage;
  if (!Array.isArray(segments) || segments.length > 3 ||
      !segments.every((part) => typeof part === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,10}$/.test(part))) malformed();
  const only = (...allowed) => Object.keys(storage).every((key) => allowed.includes(key));
  const folder = '/amt-storage/';
  if (operation === 'list' && segments.length === 0 && only('operation', 'segments')) {
    return { operation, path: folder, method: 'GET' };
  }
  const firmwareFile = segments.length === 1 && ['index.htm', 'logon.htm'].includes(segments[0]);
  const path = folder + segments.join('/');
  if (operation === 'read' && (segments.length === 3 || firmwareFile) && only('operation', 'segments')) {
    return { operation, path, method: 'GET' };
  }
  if (segments.length !== 3) malformed();
  if (operation === 'delete' && only('operation', 'segments')) return { operation, path, method: 'DELETE' };
  if (operation === 'write' && only('operation', 'segments', 'append', 'data') &&
      (append === undefined || typeof append === 'boolean') && typeof data === 'string' && data.length <= 9336) {
    const body = Buffer.from(data, 'base64');
    if (body.length <= 7000 && body.toString('base64') === data) {
      return { operation, path: append ? `${path}?append=` : path, method: 'PUT', body };
    }
  }
  malformed();
}

export function parseAdvancedMessage(data, allowDestructiveOperations) {
  let request;
  try {
    request = JSON.parse(data.toString('utf8'));
  } catch {
    malformed();
  }
  if (!request || typeof request !== 'object' || Object.keys(request).length !== 1) malformed();
  if (typeof request.body === 'string') {
    return { body: request.body, ...checkSoapRequest(request.body, allowDestructiveOperations) };
  }
  if (Object.hasOwn(request, 'storage')) {
    const storage = parseStorageRequest(request.storage);
    const method = { list: 'List', read: 'Read', write: 'Write', delete: 'Delete' }[storage.operation];
    return { storage, operation: { object: 'AMT_Storage', method, write: storage.method !== 'GET' } };
  }
  malformed();
}

export function advancedOperationOutcome(request, reply) {
  const { status } = reply;
  if (!Number.isInteger(status)) return 'unknown';
  if (status >= 400 && status < 500) return 'failed';
  if (status < 200 || status >= 300) return 'unknown';
  const confirmed = status === 202 ? 'accepted' : 'succeeded';
  if (request.storage || (!request.replyElement && reply.body.length === 0)) return confirmed;
  try {
    const { header, body } = parseSoapReply(reply.body);
    if (child(body, 'Fault', SOAP)) return 'failed';
    if (!request.replyElement) {
      const method = request.operation.method;
      const namespace = operations.has(`${EVENTING}/${method}`) ? EVENTING : TRANSFER;
      const response = `${method}Response`;
      const actions = children(header, 'Action', ADDRESSING);
      const acknowledged = actions.length ? actions.length === 1 && value(actions[0]) === `${namespace}/${response}`
        : body.children.length === 1 && Boolean(child(body, response, namespace));
      return acknowledged ? confirmed : 'unknown';
    }
    const output = children(body, request.replyElement, request.replyNamespace);
    if (output.length !== 1) return 'unknown';
    const codes = children(output[0], 'ReturnValue', request.replyNamespace);
    const code = codes.length === 1 ? integer(field(output[0], 'ReturnValue')) : null;
    if (code === null) return 'unknown';
    if (code === 4096) return 'accepted';
    return code === 0 ? confirmed : 'failed';
  } catch {
    return 'unknown';
  }
}

// AMT 的 HTTP 响应头由传输层终结。若响应体回显了本地凭据，丢弃整个响应体。
export function containsPassword(body, passwords, xml) {
  const value = body.toString('utf8');
  if ([...passwords].some((password) => body.includes(Buffer.from(password)))) return true;
  if (!xml || !value.includes('<') || (!value.includes('&') && !value.includes('<!'))) return false;
  const parser = new SaxesParser({ xmlns: true });
  const stack = [];
  let found = false;
  const includes = (text) => [...passwords].some((password) => text.includes(password));
  parser.on('error', () => { throw new Error('invalid_soap_reply'); });
  parser.on('doctype', () => { throw new Error('invalid_soap_reply'); });
  parser.on('opentag', (tag) => {
    stack.push('');
    for (const attribute of Object.values(tag.attributes)) {
      if (includes(attribute.value)) found = true;
    }
  });
  const append = (text) => {
    if (stack.length) stack[stack.length - 1] += text;
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (includes(stack.pop())) found = true;
  });
  try {
    parser.write(value).close();
  } catch {
    return true;
  }
  return found;
}
