import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../../server/config.mjs';

export async function waitForHealth(config, waitMs = 15_000) {
  const origin = new URL(config.origin);
  const hostname = { '0.0.0.0': '127.0.0.1', '::': '::1' }[config.host] ?? config.host;
  const headers = { Host: origin.host };
  if (config.trustProxy) {
    headers['X-Forwarded-Proto'] = 'https';
    headers['X-Forwarded-For'] = hostname;
  }

  const options = { hostname, port: config.port, path: '/healthz', headers, agent: false };
  let request = requestHttp;
  let certificate;
  if (config.tls) {
    // 本机探测以配置的叶证书核对身份，也支持私有 CA。
    certificate = new X509Certificate(readFileSync(config.tls.certFile));
    options.rejectUnauthorized = false;
    if (!isIP(origin.hostname.replace(/^\[|\]$/g, ''))) {
      options.servername = origin.hostname;
    }
    request = requestHttps;
  }

  const deadline = Date.now() + waitMs;
  do {
    const ready = await new Promise(resolve => {
      const probe = request(options, res => {
        if (certificate && !res.socket.getPeerCertificate()?.raw?.equals(certificate.raw)) {
          res.destroy();
          resolve(false);
          return;
        }
        if (res.statusCode !== 200) {
          res.destroy();
          resolve(false);
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          body += chunk;
          if (body.length > 128) res.destroy();
        });
        res.on('close', () => resolve(false));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body).ok === true);
          } catch {
            resolve(false);
          }
        });
      });
      probe.on('error', () => resolve(false));
      const timer = setTimeout(() => probe.destroy(), 1000);
      probe.on('close', () => clearTimeout(timer));
      probe.end();
    });
    if (ready) return true;
    await delay(250);
  } while (Date.now() < deadline);
  return false;
}

const entrypoint = process.argv[1];
if (entrypoint && existsSync(entrypoint) && pathToFileURL(realpathSync(entrypoint)).href === import.meta.url) {
  try {
    if (!(await waitForHealth(loadConfig()))) throw new Error();
  } catch {
    console.error('Doorward（amt-console 服务）未在限时内通过启动检查。');
    process.exitCode = 1;
  }
}
