#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadConfig } from '../server/config.mjs';
import { verifyAudit } from '../server/audit.mjs';

function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      'data-dir': { type: 'string' },
      'key-file': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write('用法：node tools/verify-audit.mjs [--config 路径 | --data-dir 目录 --key-file 路径]\n');
    return;
  }
  const dataDir = values['data-dir'];
  const keyFile = values['key-file'];
  if ((dataDir || keyFile) && (!dataDir || !keyFile || values.config)) {
    throw new Error('请指定配置文件，或同时指定数据目录和主密钥文件');
  }
  const result = verifyAudit(dataDir ? { dataDir, keyFile } : loadConfig(values.config));
  process.stdout.write(`审计校验通过，保留 ${result.records} 条记录，最新序号 ${result.lastSequence}。\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`审计校验失败：${error.message}\n`);
  process.exitCode = 1;
}
