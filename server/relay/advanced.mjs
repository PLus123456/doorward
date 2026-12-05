import { SaxesParser } from 'saxes';

const SOAP = 'http://www.w3.org/2003/05/soap-envelope';
const ADDRESSING = 'http://schemas.xmlsoap.org/ws/2004/08/addressing';
const WSMAN = 'http://schemas.dmtf.org/wbem/wsman/1/wsman.xsd';
const TRANSFER = 'http://schemas.xmlsoap.org/ws/2004/09/transfer';
const ENUMERATION = 'http://schemas.xmlsoap.org/ws/2004/09/enumeration';
const EVENTING = 'http://schemas.xmlsoap.org/ws/2004/08/eventing';
const CLASS_URI = /^(?:http:\/\/intel\.com\/wbem\/wscim\/1\/(?:amt-schema\/1\/AMT_|ips-schema\/1\/IPS_)|http:\/\/schemas\.dmtf\.org\/wbem\/wscim\/1\/cim-schema\/2\/CIM_)[A-Za-z][A-Za-z0-9_]*$/;

const operations = new Map([
  [`${TRANSFER}/Get`, { write: false }],
  [`${TRANSFER}/Put`, { write: true, representation: true }],
  [`${TRANSFER}/Create`, { write: true, representation: true }],
  [`${TRANSFER}/Delete`, { write: true }],
  [`${ENUMERATION}/Enumerate`, { write: false, requestName: 'Enumerate', namespace: ENUMERATION }],
  [`${ENUMERATION}/Pull`, { write: false, requestName: 'Pull', namespace: ENUMERATION }],
  [`${ENUMERATION}/Release`, { write: false, requestName: 'Release', namespace: ENUMERATION }],
  [`${EVENTING}/Subscribe`, { write: true, requestName: 'Subscribe', namespace: EVENTING }],
  [`${EVENTING}/Unsubscribe`, { write: true, requestName: 'Unsubscribe', namespace: EVENTING }],
  [`${EVENTING}/Renew`, { write: true, requestName: 'Renew', namespace: EVENTING }],
]);

const eraseName = /(?:unprovision|deprovision|unconfigure|secureerase|platformerase|securewipe|platformwipe|factoryreset|reset(?:to)?factory|restorefactory|configurationdatareset|reflashbios|rsepassword)/;
const normalize = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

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
    const node = { uri: tag.uri, name: tag.local, text: '', children: [] };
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

function headerNode(header, name, uri, optional = false) {
  const matches = header.children.filter((node) => node.name === name);
  if (optional && matches.length === 0) return null;
  if (matches.length !== 1 || matches[0].uri !== uri) malformed();
  return matches[0];
}

function headerText(header, name, uri) {
  const node = headerNode(header, name, uri);
  const value = node.text.trim();
  if (node.children.length || !value) malformed();
  return value;
}

function sameNode(node, uri, name) {
  return node?.uri === uri && node.name === name;
}

function checkDestructive(nodes, className, method) {
  if (method !== 'GetUnprovisionBlockingComponents' && eraseName.test(normalize(method ?? ''))) prohibited();
  if (eraseName.test(normalize(className))) prohibited();
  for (const node of nodes) {
    const name = normalize(node.name);
    if (name === 'rsepassword' || name === 'uefibootparametersarray') {
      if (node.children.length || node.text.trim()) prohibited();
    } else if (eraseName.test(name) || name === 'uefibootnumberofparams') {
      if (name === 'getunprovisionblockingcomponentsinput') continue;
      if (node.children.length || !/^(?:false|0)$/i.test(node.text.trim())) prohibited();
    } else if (/boot/i.test(className) && /^(?:selector|bootsource|bootoption|instanceid)$/.test(name)) {
      if (eraseName.test(normalize(node.text))) prohibited();
    }
  }
}

export function checkSoapRequest(source, allowDestructiveOperations = false) {
  const nodes = parseSoap(source);
  const envelope = nodes[0];
  if (!sameNode(envelope, SOAP, 'Envelope') || envelope.text.trim() || envelope.children.length !== 2) malformed();
  const [header, body] = envelope.children;
  if (!sameNode(header, SOAP, 'Header') || !sameNode(body, SOAP, 'Body') || header.text.trim() || body.text.trim()) malformed();
  if (headerText(header, 'To', ADDRESSING) !== '/wsman') malformed();
  if (header.children.some((node) => node.name === 'FaultTo')) malformed();
  const reply = headerNode(header, 'ReplyTo', ADDRESSING, true);
  if (reply && (reply.children.length !== 1 || reply.text.trim() ||
      headerText(reply, 'Address', ADDRESSING) !== `${ADDRESSING}/role/anonymous`)) malformed();
  const resource = headerText(header, 'ResourceURI', WSMAN);
  if (!CLASS_URI.test(resource)) malformed();
  const className = resource.slice(resource.lastIndexOf('/') + 1);
  const action = headerText(header, 'Action', ADDRESSING);
  let operation = operations.get(action);
  let method;
  if (!operation) {
    method = action.slice(resource.length + 1);
    if (action !== `${resource}/${method}` || !/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(method)) malformed();
    operation = { write: true, namespace: resource, requestName: `${method}_INPUT` };
  }
  const requestName = operation.representation ? className : operation.requestName;
  const requestNamespace = operation.representation ? resource : operation.namespace;
  if (requestName ? (body.children.length !== 1 || !sameNode(body.children[0], requestNamespace, requestName)) : body.children.length !== 0) {
    malformed();
  }
  if (!allowDestructiveOperations && operation.write) checkDestructive(nodes, className, method);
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
    checkSoapRequest(request.body, allowDestructiveOperations);
    return { body: request.body };
  }
  if (Object.hasOwn(request, 'storage')) return { storage: parseStorageRequest(request.storage) };
  malformed();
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
