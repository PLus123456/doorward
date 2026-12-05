import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import qrcode from 'qrcode-generator';

const deriveKey = promisify(scrypt);
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const issuer = 'AMT Console';

export const TOTP_STEP_MS = 30_000;

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function randomToken() {
  return randomBytes(32).toString('base64url');
}

export function dummyPasswordHash() {
  return { scheme: 'scrypt-v1', salt: randomBytes(16).toString('hex'), digest: randomBytes(32).toString('hex') };
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const digest = await deriveKey(password, salt, 32, scryptOptions);
  return { scheme: 'scrypt-v1', salt: salt.toString('hex'), digest: digest.toString('hex') };
}

export async function verifyPassword(password, stored) {
  const expected = Buffer.from(stored.digest, 'hex');
  const actual = await deriveKey(password, Buffer.from(stored.salt, 'hex'), 32, scryptOptions);
  return stored.scheme === 'scrypt-v1' && expected.length === actual.length && timingSafeEqual(actual, expected);
}

function base32(bytes) {
  let value = 0;
  let bits = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += alphabet[(value >>> bits) & 31];
    }
  }
  if (bits) output += alphabet[(value << (5 - bits)) & 31];
  return output;
}

export function totpSetup(username, secretBytes) {
  const secret = base32(secretBytes);
  const name = `${encodeURIComponent(issuer)}:${encodeURIComponent(username)}`;
  const otpauthUrl = `otpauth://totp/${name}?secret=${secret}&issuer=${encodeURIComponent(issuer)}`;
  const qr = qrcode(0, 'M');
  qr.addData(otpauthUrl, 'Byte');
  qr.make();
  return { secret, otpauthUrl, qrSvg: qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true }) };
}

function oneTimeCode(secret, counter) {
  const movingFactor = Buffer.alloc(8);
  movingFactor.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(movingFactor).digest();
  const offset = mac[mac.length - 1] & 15;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, '0');
}

export function totpCode(secret, time) {
  return oneTimeCode(secret, Math.floor(time / TOTP_STEP_MS));
}

export function verifyTotp(secret, code, time, lastUsed = -1) {
  if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) return null;
  const submitted = Buffer.from(code);
  const counter = Math.floor(time / TOTP_STEP_MS);
  const matches = [counter, counter - 1, counter + 1].filter(candidate =>
    candidate >= 0 && timingSafeEqual(Buffer.from(oneTimeCode(secret, candidate)), submitted));
  if (matches.some(candidate => candidate <= lastUsed)) return null;
  return matches[0] ?? null;
}

export function createRecoveryCodes() {
  return Array.from({ length: 10 }, () => base32(randomBytes(12)).match(/.{5}/g).join('-'));
}

export function recoveryCodeHash(code) {
  const normalized = code.toUpperCase().replace(/[ -]/g, '');
  return sha256(normalized);
}

export function findRecoveryCode(hashList, code) {
  if (typeof code !== 'string' || code.length > 40) return -1;
  const submitted = Buffer.from(recoveryCodeHash(code), 'hex');
  let found = -1;
  for (const [position, hash] of hashList.entries()) {
    if (timingSafeEqual(Buffer.from(hash, 'hex'), submitted)) found = position;
  }
  return found;
}
