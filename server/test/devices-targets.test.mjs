import assert from 'node:assert/strict';
import test from 'node:test';
import { createTargetPolicy, formatAllowedTargets, normalizeAddress } from '../targets.mjs';

const denied = { status: 422, code: 'host_not_allowed' };

test('系统展示保留每条地址的端口，IPv6 地址和网段有明确的边界', () => {
  const rules = [
    { address: '192.0.2.10', ports: [16992, 16994, 16992] },
    { address: '192.0.2.0/24', ports: [16992] },
    { address: '2001:db8::1', ports: [16993] },
    { address: '2001:db8::/48', ports: [16995, 16993] },
  ];
  assert.deepEqual(formatAllowedTargets(rules), [
    '192.0.2.10:16992,16994', '192.0.2.0/24:16992',
    '[2001:db8::1]:16993', '[2001:db8::/48]:16995,16993',
  ]);
  assert.deepEqual(rules[0].ports, [16992, 16994, 16992]);
});

test('目标只允许明确登记的 IP 或 CIDR 端口，IPv6 同址写法合并', () => {
  const policy = createTargetPolicy({
    allowedTargets: [
      { address: '192.0.2.0/24', ports: [16992, 16994] },
      { address: '2001:db8:abcd::/48', ports: [16993] },
    ],
  }, () => ({}));

  assert.deepEqual(policy.assertAllowed('::ffff:192.0.2.18', 16992), {
    host: '192.0.2.18', port: 16992, tls: false,
  });
  assert.deepEqual(policy.assertAllowed('2001:0DB8:abcd:0:0:0:0:A', 16993, { tls: true }), {
    host: '2001:db8:abcd::a', port: 16993, tls: true,
  });
  assert.equal(normalizeAddress('2001:0DB8:abcd:0:0:0:0:A'), normalizeAddress('2001:db8:abcd::a'));
  assert.throws(() => policy.assertAllowed('192.0.2.18', 16993), denied);
  assert.throws(() => policy.assertAllowed('192.0.3.18', 16992), denied);
  assert.throws(() => policy.assertAllowed('192.0.2.018', 16992), denied);
  assert.throws(() => policy.assertAllowed('device.invalid', 16992), denied);
  assert.throws(() => policy.assertAllowed('2001:db8:abcd::1%en0', 16993), denied);
  assert.throws(() => createTargetPolicy({ allowedTargets: [{ address: '192.0.2.0/33', ports: [16992] }] }));
  assert.throws(() => createTargetPolicy({ allowedTargets: [{ address: '192.0.2.0/24', ports: [0] }] }));
});

test('每次校验都查看本机接口，白名单覆盖也无法联到本机或特殊地址', () => {
  let interfaces = {};
  const policy = createTargetPolicy({
    host: '192.0.2.52',
    allowedTargets: [
      { address: '0.0.0.0/0', ports: [16992] },
      { address: '::/0', ports: [16992] },
    ],
  }, () => interfaces);
  const host = '192.0.2.19';
  assert.equal(policy.assertAllowed(host, 16992).host, host);
  interfaces = { ethernet: [{ address: host }, { address: 'fd00:0:0:0:0:0:0:1' }] };
  for (const address of [
    host, '::ffff:192.0.2.19', '192.0.2.52', 'fd00::1', '127.1.2.3', '::1',
    '::ffff:127.0.0.1', '0.0.0.0', '169.254.1.2', '224.0.1.3', 'fe80::123',
    'ff02::1', '64:ff9b::7f00:1',
  ]) {
    assert.throws(() => policy.assertAllowed(address, 16992), denied, address);
  }
});

test('演示仅把一个已列入白名单的文档地址映射到受信 Unix socket', () => {
  const config = {
    mode: 'demo',
    allowedTargets: [{ address: '192.0.2.0/24', ports: [16992, 16994, 16995] }],
    localFake: { host: '192.0.2.10', wsmanSocket: '/tmp/wsman.sock', redirectionSocket: '/tmp/redir.sock' },
  };
  const policy = createTargetPolicy(config, () => ({}));
  assert.equal(policy.assertAllowed('192.0.2.10', 16992).socketPath, '/tmp/wsman.sock');
  assert.equal(policy.assertAllowed('192.0.2.10', 16994, { service: 'redirection' }).socketPath, '/tmp/redir.sock');
  assert.throws(() => policy.assertAllowed('192.0.2.10', 16994), denied);
  assert.throws(() => policy.assertAllowed('192.0.2.10', 16995, { service: 'redirection', tls: true }), denied);
  assert.throws(() => policy.assertAllowed('192.0.2.11', 16992), denied);
  assert.throws(() => policy.assertAllowed('127.0.0.1', 16992), denied);
  assert.throws(() => createTargetPolicy({ ...config, mode: 'production' }), /localFake/);
  const withoutTargets = createTargetPolicy({ ...config, allowedTargets: [] }, () => ({}));
  assert.throws(() => withoutTargets.assertAllowed('192.0.2.10', 16992), denied);
});
