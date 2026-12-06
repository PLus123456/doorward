import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { digestAuthorization } from './digest.mjs';

const maxBodyBytes = 2 * 1024 * 1024;
const minWsmanTimeoutMs = 15_000;
const storageEntryPath = /^\/amt-storage\/(?:[a-z\d_-][a-z\d_.-]{0,10}\/){2}[a-z\d_-][a-z\d_.-]{0,10}$/i;
const messages = {
  device_unreachable: '连不上这台 AMT。',
  amt_auth_failed: 'AMT 不认存着的账号密码。',
  amt_error: 'AMT 返回了错误。',
  not_available: '现在的状态下不能做这个动作。',
};

export class AmtError extends Error {
  constructor(code, message = messages[code]) {
    super(message);
    this.name = 'AmtError';
    this.code = code;
  }
}

export class AmtTimeoutError extends AmtError {
  constructor() {
    super('device_unreachable');
    this.name = 'AmtTimeoutError';
  }
}

function connectionOptions(target) {
  if (target.socketPath !== undefined) {
    if (typeof target.socketPath !== 'string' || !isAbsolute(target.socketPath) || target.tls === true) throw new AmtError('device_unreachable');
    return { socketPath: target.socketPath };
  }
  const { host, port } = target;
  if (!isIP(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AmtError('device_unreachable');
  }
  return { host, port };
}

function request(target, command, body, signal, authorization) {
  const options = connectionOptions(target);
  const transport = target.tls === true ? https : http;
  return new Promise((resolve, reject) => {
    const onConnectionError = () => reject(new AmtError('device_unreachable'));
    const headers = { 'Content-Type': command.contentType, 'Content-Length': body.length };
    if (authorization) headers.Authorization = authorization;
    let outgoing;
    try {
      outgoing = transport.request({
        ...options, path: command.path, method: command.method, agent: false, headers, signal, maxHeaderSize: 16 * 1024,
      });
    } catch {
      onConnectionError();
      return;
    }
    outgoing.once('error', onConnectionError);
    outgoing.once('response', (response) => {
      const chunks = [];
      let total = 0;
      response.once('error', onConnectionError);
      response.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBodyBytes) {
          reject(new AmtError('amt_error'));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.once('end', () => {
        resolve({
          status: response.statusCode,
          body: Buffer.concat(chunks, total),
          serverVersion: /^Intel\(R\) Active Management Technology\s+(\d+(?:\.\d+){1,4})\b/i.exec(response.headers.server ?? '')?.[1] ?? null,
          challenges: response.headersDistinct['www-authenticate'] ?? [],
        });
      });
    });
    outgoing.end(body);
  });
}

async function targetFor(resolveTarget) {
  const target = await resolveTarget();
  if (typeof target?.username !== 'string' || !target.username || typeof target?.password !== 'string' || !target.password) {
    throw new AmtError('amt_auth_failed');
  }
  return { host: target.host, port: target.port, tls: target.tls, socketPath: target.socketPath, username: target.username, password: target.password };
}

async function requestBeforeDeadline(target, command, bytes, timeoutMs, signal, authorization) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    return await request(target, command, bytes, requestSignal, authorization);
  } catch (error) {
    if (error.code === 'device_unreachable' && deadline.aborted && requestSignal.reason === deadline.reason) {
      throw new AmtTimeoutError();
    }
    throw error;
  }
}

async function withDigest({ resolveTarget, body, timeoutMs = minWsmanTimeoutMs, signal, beforeSend }, command) {
  if (!Buffer.isBuffer(body) && typeof body !== 'string') throw new AmtError('amt_error');
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  if (bytes.length > maxBodyBytes) throw new AmtError('amt_error');
  if (signal?.aborted) throw new AmtError('device_unreachable');

  const target = await targetFor(resolveTarget);
  beforeSend?.();
  let reply = await requestBeforeDeadline(target, command, bytes, timeoutMs, signal);
  if (reply.status === 401) {
    let authorization;
    try {
      authorization = digestAuthorization(reply.challenges, target, command.method, command.path, bytes);
    } catch {
      throw new AmtError('amt_auth_failed');
    }
    if (!authorization) throw new AmtError('amt_auth_failed');
    // 应答质询之前重新校验目标。配置在此期间变更时，由调用方发起新的操作。
    const current = await targetFor(resolveTarget);
    if (Object.keys(target).some((key) => target[key] !== current[key])) throw new AmtError('device_unreachable');
    beforeSend?.();
    const authenticated = await requestBeforeDeadline(current, command, bytes, timeoutMs, signal, authorization);
    if (authenticated.status === 401) throw new AmtError('amt_auth_failed');
    reply = { ...authenticated, serverVersion: authenticated.serverVersion ?? reply.serverVersion };
  }
  return { status: reply.status, body: reply.body, serverVersion: reply.serverVersion };
}

export function requestWsman({ timeoutMs = minWsmanTimeoutMs, ...options }) {
  return withDigest({ ...options, timeoutMs: Math.max(timeoutMs, minWsmanTimeoutMs) },
    { method: 'POST', path: '/wsman', contentType: 'application/soap+xml; charset=UTF-8' });
}

export async function requestAmtStorage({ method, path, body = Buffer.alloc(0), ...options }) {
  if (typeof path !== 'string' || /[\s]/.test(path) || (!Buffer.isBuffer(body) && typeof body !== 'string')) throw new AmtError('amt_error');
  const storageIndex = method === 'GET' && ['/amt-storage/', '/amt-storage/index.htm', '/amt-storage/logon.htm'].includes(path);
  const entry = method === 'PUT' ? path.replace(/\?append=$/, '') : path;
  const storageItem = ['GET', 'PUT', 'DELETE'].includes(method) && storageEntryPath.test(entry);
  if ((!storageIndex && !storageItem) || (method !== 'PUT' && body.length !== 0) || Buffer.byteLength(body) > 7000) {
    throw new AmtError('amt_error');
  }
  return withDigest({ ...options, body }, { method, path, contentType: 'application/octet-stream' });
}
