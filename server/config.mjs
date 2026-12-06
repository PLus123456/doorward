import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isIP } from 'node:net';

const webhookMarkerHost = 'configured-webhook.invalid';
export const webhookMarkerUrl = `https://${webhookMarkerHost}/`;

function invalid(field) {
  throw new Error(`服务器配置字段无效：${field}`);
}
function number(raw, field, fallback, min, max) {
  const n = raw[field] ?? fallback;
  if (!Number.isSafeInteger(n) || n < min || n > max) invalid(field);
  return n;
}
function absolute(value, field) {
  if (typeof value !== 'string' || !isAbsolute(value)) invalid(field);
  return resolve(value);
}
function flag(raw, field) {
  if (field in raw && typeof raw[field] !== 'boolean') invalid(field);
  return raw[field] === true;
}

export function normalizeWebhookUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const text = value.trim();
  if (!text) return '';
  let url;
  try { url = new URL(text); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.href.includes('#') || url.href.length > 2048) return null;
  return url.href;
}

function configuredWebhook(raw) {
  const field = Object.hasOwn(raw, 'webhookUrl') ? 'webhookUrl' : 'webhookOrigin';
  const url = normalizeWebhookUrl(raw[field] ?? '');
  if (url === null) invalid(field);
  if (url) {
    const { hostname, origin } = new URL(url);
    if (hostname.replace(/\.$/, '') === webhookMarkerHost || (field === 'webhookOrigin' && url !== origin + '/')) invalid(field);
  }
  return url;
}

export function parseConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('config');
  const dataDir = absolute(raw.dataDir, 'dataDir');
  const keyFile = absolute(raw.keyFile, 'keyFile');
  const keyRelative = relative(dataDir, keyFile);
  if (!(keyRelative === '..' || keyRelative.startsWith('..' + sep))) invalid('keyFile');
  const host = raw.host ?? '127.0.0.1';
  if (!isIP(host)) invalid('host');
  const port = number(raw, 'port', 3010, 0, 65535);
  const allowHttp = flag(raw, 'allowHttp');
  const trustProxy = flag(raw, 'trustProxy');
  const allowDestructiveOperations = flag(raw, 'allowDestructiveOperations');
  let tls;
  if (raw.tls != null) {
    tls = { certFile: absolute(raw.tls.certFile, 'tls.certFile'), keyFile: absolute(raw.tls.keyFile, 'tls.keyFile') };
  }
  if (tls && trustProxy) invalid('trustProxy');
  if (trustProxy && !['127.0.0.1','::1'].includes(host)) invalid('host');
  const https = !!(tls || trustProxy);
  if (!https && !allowHttp) invalid('allowHttp');
  const defaultOrigin = `${https ? 'https':'http'}://${isIP(host) === 6 ? '[' + host + ']' : host}${port ? ':' + port : ''}`;
  const url = new URL(raw.origin ?? defaultOrigin);
  if (url.protocol !== (https ? 'https:' : 'http:') || url.username || url.password || url.href !== url.origin + '/') invalid('origin');
  const mode = raw.mode ?? 'production';
  if (!['production','demo'].includes(mode)) invalid('mode');
  if (mode === 'demo' && host !== '127.0.0.1') invalid('host');
  if (raw.localFake && mode !== 'demo') invalid('localFake');
  if (mode === 'demo' && (!raw.localFake || raw.localFake.host !== '192.0.2.10')) invalid('localFake.host');
  const localFake = raw.localFake ? {
    host: raw.localFake.host,
    wsmanSocket: absolute(raw.localFake.wsmanSocket, 'localFake.wsmanSocket'),
    redirectionSocket: absolute(raw.localFake.redirectionSocket, 'localFake.redirectionSocket')
  } : undefined;
  const allowedTargets = raw.allowedTargets ?? [];
  if (!Array.isArray(allowedTargets) || (mode === 'demo' && allowedTargets.some(rule => rule.address !== localFake.host))) invalid('allowedTargets');
  return {
    host, port, origin: url.origin, dataDir, keyFile, tls, allowHttp, trustProxy, mode, localFake,
    allowedTargets, webhookUrl: configuredWebhook(raw), allowDestructiveOperations,
    auditMaxBytes: number(raw,'auditMaxBytes',32*1024*1024, 4096, 1024**3),
    auditRetentionDays: number(raw,'auditRetentionDays',365,1,3650),
    maxBodyBytes: number(raw,'maxBodyBytes',64*1024,1024,1024*1024),
    devicePollIntervalMs: number(raw,'devicePollIntervalMs',30_000,1000,3600_000),
    relay: raw.relay ?? {}
  };
}

export function loadConfig(path = process.env.AMT_CONSOLE_CONFIG ?? '/etc/amt-console/config.json') {
  const raw = JSON.parse(readFileSync(path,'utf8'));
  if (process.env.CREDENTIALS_DIRECTORY) raw.keyFile = join(process.env.CREDENTIALS_DIRECTORY,'master.key');
  return parseConfig(raw);
}
