import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { isAbsolute } from 'node:path';
import { ApiError } from './errors.mjs';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) {
  blocked.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 96], ['fe80::', 10], ['ff00::', 8],
  // 拒绝可将 IPv6 地址转换为 IPv4 目的地址的标准转换网段。
  ['::ffff:0:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['2001::', 32], ['2002::', 16],
]) {
  blocked.addSubnet(address, prefix, 'ipv6');
}

const demoAddresses = new BlockList();
for (const address of ['192.0.2.0', '198.51.100.0', '203.0.113.0']) {
  demoAddresses.addSubnet(address, 24, 'ipv4');
}

const demoServices = {
  wsman: { key: 'wsmanSocket', port: 16992 },
  redirection: { key: 'redirectionSocket', port: 16994 },
};

export function normalizeAddress(value) {
  if (typeof value !== 'string') return null;
  const address = value.trim();
  if (address.includes('%')) return null;
  const version = isIP(address);
  if (version === 4) return address;
  if (version !== 6) return null;
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function formatAllowedTargets(rules = []) {
  return rules.map(({ address, ports }) => {
    const host = address.includes(':') ? `[${address}]` : address;
    return `${host}:${[...new Set(ports)].join(',')}`;
  });
}

function makeRule(entry) {
  const cidr = typeof entry?.address === 'string' ? entry.address.split('/') : [];
  const address = normalizeAddress(cidr[0]);
  if (!address || cidr.length > 2 || !Array.isArray(entry.ports) ||
      !entry.ports.length || !entry.ports.every(validPort)) {
    throw new Error('allowedTargets 必须为 IP 地址或 CIDR 指定有效的端口。');
  }
  const version = isIP(address);
  const family = `ipv${version}`;
  const addresses = new BlockList();
  if (cidr.length === 1) {
    addresses.addAddress(address, family);
  } else {
    const prefix = Number(cidr[1]);
    const maxPrefix = version === 4 ? 32 : 128;
    if (!/^\d{1,3}$/.test(cidr[1]) || prefix > maxPrefix ||
        isIP(cidr[0].trim()) !== version) {
      throw new Error('allowedTargets 含有无效的 CIDR 前缀。');
    }
    addresses.addSubnet(address, prefix, family);
  }
  return { addresses, family, ports: new Set(entry.ports) };
}

function readLocalFake(config) {
  if (config.localFake == null) return null;
  if (config.mode !== 'demo') throw new Error('localFake 只能用于演示模式。');
  const host = normalizeAddress(config.localFake.host);
  const sockets = {};
  for (const { key } of Object.values(demoServices)) {
    const path = config.localFake[key];
    if (path == null) continue;
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) {
      throw new Error('localFake 需要绝对 Unix socket 路径。');
    }
    sockets[key] = path;
  }
  if (!host || !demoAddresses.check(host, 'ipv4') || !Object.keys(sockets).length) {
    throw new Error('localFake 需要一个文档专用 IPv4 地址和 Unix socket。');
  }
  return { host, sockets };
}

function ownInterfaceAddresses(interfaces) {
  const addresses = new Set();
  for (const entries of Object.values(interfaces)) {
    for (const { address } of entries ?? []) {
      const ip = normalizeAddress(address.split('%')[0]);
      if (ip) addresses.add(ip);
    }
  }
  return addresses;
}

function hostNotAllowed() {
  return new ApiError(422, 'host_not_allowed', '此地址或端口不在服务器允许连接的范围内。');
}

export function createTargetPolicy(config, interfaces = networkInterfaces) {
  const { allowedTargets = [], ownAddresses = [], host: listenHost } = config;
  if (!Array.isArray(allowedTargets) || !Array.isArray(ownAddresses)) {
    throw new Error('allowedTargets 和 ownAddresses 必须是数组。');
  }
  const rules = allowedTargets.map(makeRule);
  const localFake = readLocalFake(config);
  const configuredSelf = new Set([listenHost, ...ownAddresses].map(normalizeAddress));
  const demo = config.mode === 'demo';

  return {
    assertAllowed(host, port, { service = 'wsman', tls = false } = {}) {
      const address = normalizeAddress(host);
      if (!address || !validPort(port)) throw hostNotAllowed();
      const family = `ipv${isIP(address)}`;
      if (blocked.check(address, family) || configuredSelf.has(address) ||
          ownInterfaceAddresses(interfaces()).has(address) ||
          !rules.some(rule => rule.family === family && rule.ports.has(port) &&
            rule.addresses.check(address, family))) {
        throw hostNotAllowed();
      }
      if (!demo) return { host: address, port, tls };
      const target = demoServices[service];
      const socketPath = target && localFake?.sockets[target.key];
      if (address !== localFake?.host || !socketPath || tls || port !== target.port) {
        throw hostNotAllowed();
      }
      return { host: address, port, tls, socketPath };
    },
  };
}
