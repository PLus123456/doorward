import { createHash, randomBytes } from 'node:crypto';

const algorithms = new Map([
  ['MD5', 'md5'],
  ['MD5-SESS', 'md5'],
  ['SHA-256', 'sha256'],
  ['SHA-256-SESS', 'sha256'],
  ['SHA-512-256', 'sha512-256'],
  ['SHA-512-256-SESS', 'sha512-256'],
]);

export function parseDigest(header) {
  if (typeof header !== 'string' || !/^Digest[ \t]+/i.test(header)) return null;
  const fields = Object.create(null);
  const input = header.replace(/^Digest[ \t]+/i, '');
  const parameter = /[ \t]*([\w-]+)[ \t]*=[ \t]*(?:"((?:[^"\\\r\n]|\\[^\r\n])*)"|([^,\s"]+))[ \t]*(?:,|$)/y;
  while (parameter.lastIndex < input.length) {
    const match = parameter.exec(input);
    if (!match) return null;
    const key = match[1].toLowerCase();
    if (Object.hasOwn(fields, key)) return null;
    fields[key] = match[2] === undefined ? match[3] : match[2].replace(/\\(.)/g, '$1');
  }
  return fields;
}

export function digestResponse({ algorithm, username, password, realm, nonce, nc, cnonce, qop, method, uri, body }) {
  const hashAlgorithm = algorithms.get(algorithm);
  const hash = (value) => createHash(hashAlgorithm).update(value).digest('hex');
  let ha1 = hash(`${username}:${realm}:${password}`);
  if (algorithm.endsWith('-SESS')) ha1 = hash(`${ha1}:${nonce}:${cnonce}`);
  const entity = qop === 'auth-int' ? `:${hash(body)}` : '';
  const ha2 = hash(`${method}:${uri}${entity}`);
  return hash(qop ? `${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}` : `${ha1}:${nonce}:${ha2}`);
}

function quote(value) {
  return `"${value.replace(/["\\]/g, '\\$&')}"`;
}

export function digestAuthorization(challengeHeaders, target, method, uri, body) {
  for (const header of challengeHeaders) {
    const challenge = parseDigest(header);
    if (!challenge?.realm || !challenge.nonce || /[\r\n]/.test(target.username)) continue;
    const { realm, nonce, opaque } = challenge;
    const algorithm = (challenge.algorithm ?? 'MD5').toUpperCase();
    if (!algorithms.has(algorithm)) continue;
    const modes = (challenge.qop ?? '').split(',').map((value) => value.trim().toLowerCase());
    const qop = ['auth-int', 'auth'].find((value) => modes.includes(value));
    if (challenge.qop !== undefined && !qop) continue;
    const nc = '00000001';
    const cnonce = randomBytes(16).toString('hex');
    const { username, password } = target;
    const response = digestResponse({ algorithm, username, password, realm, nonce, nc, cnonce, qop, method, uri, body });
    const fields = [
      `username=${quote(username)}`, `realm=${quote(realm)}`, `nonce=${quote(nonce)}`,
      `uri=${quote(uri)}`, `response=${quote(response)}`,
    ];
    if (challenge.algorithm !== undefined) fields.push(`algorithm=${algorithm}`);
    if (opaque !== undefined) fields.push(`opaque=${quote(opaque)}`);
    if (qop) fields.push(`qop=${qop}`, `nc=${nc}`);
    if (qop || algorithm.endsWith('-SESS')) fields.push(`cnonce=${quote(cnonce)}`);
    return `Digest ${fields.join(', ')}`;
  }
  return null;
}
