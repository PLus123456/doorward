import { randomUUID } from 'node:crypto';
import { SaxesParser } from 'saxes';
import { AmtError, requestWsman } from './transport.mjs';

export const ns = {
  soap: 'http://www.w3.org/2003/05/soap-envelope',
  address: 'http://schemas.xmlsoap.org/ws/2004/08/addressing',
  wsman: 'http://schemas.dmtf.org/wbem/wsman/1/wsman.xsd',
  transfer: 'http://schemas.xmlsoap.org/ws/2004/09/transfer',
  enumeration: 'http://schemas.xmlsoap.org/ws/2004/09/enumeration',
};

const resourcePrefixes = {
  AMT: 'http://intel.com/wbem/wscim/1/amt-schema/1/',
  IPS: 'http://intel.com/wbem/wscim/1/ips-schema/1/',
  CIM: 'http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/',
};
const maxEnumerationPages = 64;
const maxEnumerationItems = 4096;
const decoder = new TextDecoder('utf-8', { fatal: true });

export function resourceUri(name) {
  const prefix = resourcePrefixes[name.slice(0, 3)];
  if (!prefix || !/^(AMT|IPS|CIM)_[A-Za-z0-9_]+$/.test(name)) throw new AmtError('amt_error');
  return `${prefix}${name}`;
}

export function xmlText(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[character]);
}

export function soapDocument(header, body) {
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    `<s:Envelope xmlns:s="${ns.soap}" xmlns:a="${ns.address}" xmlns:w="${ns.wsman}" xmlns:n="${ns.enumeration}">` +
    `<s:Header>${header}</s:Header><s:Body>${body}</s:Body></s:Envelope>`;
}

function requestDocument(resource, action, body = '') {
  const header = `<a:Action>${action}</a:Action><a:To>/wsman</a:To><w:ResourceURI>${resource}</w:ResourceURI>` +
    `<a:MessageID>uuid:${randomUUID()}</a:MessageID><a:ReplyTo><a:Address>${ns.address}/role/anonymous</a:Address></a:ReplyTo>` +
    '<w:OperationTimeout>PT60S</w:OperationTimeout>';
  return soapDocument(header, body);
}

export function endpointReference(name, selectors) {
  const entries = Object.entries(selectors).map(([key, value]) => `<w:Selector Name="${xmlText(key)}">${xmlText(value)}</w:Selector>`);
  return `<a:Address>${ns.address}</a:Address><a:ReferenceParameters><w:ResourceURI>${resourceUri(name)}</w:ResourceURI>` +
    `<w:SelectorSet>${entries.join('')}</w:SelectorSet></a:ReferenceParameters>`;
}

export function parseSoap(document) {
  let root;
  let elements = 0;
  const stack = [];
  const parser = new SaxesParser({ xmlns: true });
  const malformed = () => { throw new AmtError('amt_error'); };
  parser.on('error', malformed);
  parser.on('doctype', malformed);
  parser.on('opentag', ({ local, uri, attributes }) => {
    if (++elements > 16000 || stack.length >= 48) malformed();
    const element = { name: local, namespace: uri, children: [], attributes, text: '' };
    const parent = stack.at(-1);
    if (parent) parent.children.push(element);
    else root = element;
    stack.push(element);
  });
  parser.on('closetag', () => {
    const element = stack.pop();
    if (element.name !== 'Value' || element.namespace !== ns.soap) return;
    const qname = /^(?:([\w.-]+):)?[\w.-]+$/.exec(value(element) ?? '');
    if (qname) element.qnameNamespace = parser.resolve(qname[1] ?? '');
  });
  const addText = (text) => {
    const element = stack.at(-1);
    if (element) element.text += text;
  };
  parser.on('text', addText);
  parser.on('cdata', addText);
  try {
    parser.write(typeof document === 'string' ? document : decoder.decode(document)).close();
  } catch {
    malformed();
  }

  if (root?.name !== 'Envelope' || root.namespace !== ns.soap) malformed();
  const bodies = children(root, 'Body', ns.soap);
  if (bodies.length !== 1) malformed();
  return { header: child(root, 'Header', ns.soap), body: bodies[0] };
}

export function children(element, name, namespace) {
  return element?.children.filter((part) => part.name === name && (namespace === undefined || part.namespace === namespace)) ?? [];
}

export function child(element, name, namespace) {
  return children(element, name, namespace)[0] ?? null;
}

export function value(element) {
  return element && element.children.length === 0 ? element.text.trim() || null : null;
}

export function field(element, name) {
  return value(child(element, name));
}

export function integer(text) {
  if (text === null || !/^\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : null;
}

export function boolean(text) {
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  return null;
}

function soapFaultCodes(code) {
  const chain = [];
  while (code) {
    const values = children(code, 'Value', ns.soap);
    const subcodes = children(code, 'Subcode', ns.soap);
    if (values.length !== 1 || subcodes.length > 1 || code.children.length !== 1 + subcodes.length) return [];
    const [entry] = values;
    chain.push({ name: value(entry)?.split(':').at(-1), namespace: entry.qnameNamespace });
    [code] = subcodes;
  }
  return chain;
}

export class SoapFault extends AmtError {
  constructor(status, element) {
    super('amt_error');
    const codes = children(element, 'Code', ns.soap);
    const [primary, ...subcodes] = codes.length === 1 ? soapFaultCodes(codes[0]) : [];
    const [first] = subcodes;
    this.unavailable = status === 400 || status === 404 ||
      ['InvalidResourceURI', 'DestinationUnreachable', 'ActionNotSupported', 'InvalidSelectors'].includes(first?.name);
    this.accessDenied = status === 403 || subcodes.some(({ name }) => name === 'AccessDenied');
    const last = subcodes.at(-1);
    this.unsupportedResource = !this.accessDenied && primary?.name === 'Sender' && primary.namespace === ns.soap &&
      last?.name === 'InvalidResourceURI' && last.namespace === ns.wsman &&
      (subcodes.length === 1 || (subcodes.length === 2 && first.name === 'DestinationUnreachable' && first.namespace === ns.address));
  }
}

export class Wsman {
  constructor({ operationDeadline, ...options }) {
    this.options = options;
    this.operationDeadline = operationDeadline;
    this.serverVersion = null;
  }

  async #call(resource, action, body, beforeSend = this.options.beforeSend) {
    // 只在启动下一条请求前检查整体预算，让单条请求始终拥有完整超时。
    if (this.operationDeadline !== undefined && Date.now() >= this.operationDeadline) throw new AmtError('device_unreachable');
    const response = await requestWsman({ ...this.options, body: requestDocument(resource, action, body), beforeSend });
    this.serverVersion ??= response.serverVersion;
    let result;
    try {
      ({ body: result } = parseSoap(response.body));
    } catch (error) {
      if ([400, 403, 404].includes(response.status)) throw new SoapFault(response.status);
      throw error;
    }
    const faults = children(result, 'Fault', ns.soap);
    if (response.status !== 200 || faults.length) {
      throw new SoapFault(response.status, result.children.length === 1 ? faults[0] : null);
    }
    return result;
  }

  async get(name) {
    const resource = resourceUri(name);
    const result = await this.#call(resource, `${ns.transfer}/Get`);
    const [payload] = result.children;
    if (result.children.length !== 1) throw new AmtError('amt_error');
    if (payload.name === name && payload.namespace === resource) return payload;
    if (payload.name === 'GetResponse' && payload.namespace === ns.transfer && payload.children.length === 1) {
      return this.#expected(payload, name, resource);
    }
    throw new AmtError('amt_error');
  }

  async put(name, fields, beforeSend) {
    const resource = resourceUri(name);
    const values = Object.entries(fields).map(([key, item]) => `<r:${key}>${xmlText(item)}</r:${key}>`).join('');
    await this.#call(resource, `${ns.transfer}/Put`, `<r:${name} xmlns:r="${resource}">${values}</r:${name}>`, beforeSend);
  }

  async invoke(name, method, fields = {}, references = {}, beforeSend) {
    const resource = resourceUri(name);
    const values = Object.entries(fields).map(([key, item]) => `<r:${key}>${xmlText(item)}</r:${key}>`).join('');
    const endpoints = Object.entries(references).map(([key, item]) => `<r:${key}>${item}</r:${key}>`).join('');
    const result = await this.#call(resource, `${resource}/${method}`, `<r:${method}_INPUT xmlns:r="${resource}">${values}${endpoints}</r:${method}_INPUT>`, beforeSend);
    return this.#expected(result, `${method}_OUTPUT`, resource);
  }

  async enumerate(name, derivedClasses = []) {
    const resource = resourceUri(name);
    const acceptedClasses = new Set([name, ...derivedClasses]);
    let response = await this.#call(resource, `${ns.enumeration}/Enumerate`, '<n:Enumerate/>');
    let page = this.#expected(response, 'EnumerateResponse', ns.enumeration);
    const items = [];
    let cursor;
    try {
      for (let count = 0; count < maxEnumerationPages; count++) {
        const group = child(page, 'Items', ns.enumeration) ?? child(page, 'Items', ns.wsman);
        for (const item of group?.children ?? []) {
          if (acceptedClasses.has(item.name) && item.namespace === resourceUri(item.name)) items.push(item);
        }
        if (items.length > maxEnumerationItems) throw new AmtError('amt_error');
        const nextCursor = field(page, 'EnumerationContext');
        if (child(page, 'EndOfSequence', ns.enumeration)) {
          cursor = null;
          return items;
        }
        // Enumerate 直接返回全部对象时，响应里不会给出续读游标。
        if (!nextCursor && (count === 0 || group)) {
          cursor = null;
          return items;
        }
        if (!nextCursor || nextCursor.length > 1024 || (nextCursor === cursor && !group?.children.length)) throw new AmtError('amt_error');
        cursor = nextCursor;
        const pull = `<n:Pull><n:EnumerationContext>${xmlText(cursor)}</n:EnumerationContext><n:MaxElements>128</n:MaxElements></n:Pull>`;
        response = await this.#call(resource, `${ns.enumeration}/Pull`, pull);
        page = this.#expected(response, 'PullResponse', ns.enumeration);
      }
      throw new AmtError('amt_error');
    } finally {
      if (cursor) {
        const release = `<n:Release><n:EnumerationContext>${xmlText(cursor)}</n:EnumerationContext></n:Release>`;
        await this.#call(resource, `${ns.enumeration}/Release`, release).catch(() => {});
      }
    }
  }

  #expected(element, name, namespace) {
    const result = child(element, name, namespace);
    if (!result) throw new AmtError('amt_error');
    return result;
  }
}

export async function optional(promise, fallback = null) {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof SoapFault && (error.unavailable || error.accessDenied)) return fallback;
    throw error;
  }
}
