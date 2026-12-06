#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadConfig } from '../server/config.mjs';
import { verifyAudit } from '../server/audit.mjs';

function options() {
  try {
    return parseArgs({
      options: {
        config: { type: 'string' },
        'data-dir': { type: 'string' },
        'key-file': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }).values;
  } catch {
    throw new Error('命令参数无效，请用 --help 查看用法');
  }
}

function configuration(path) {
  try {
    return loadConfig(path);
  } catch {
    throw new Error('无法读取有效的服务器配置');
  }
}

function main() {
  const values = options();
  if (values.help) {
    process.stdout.write('用法：node tools/verify-audit.mjs [--config 路径 | --data-dir 目录 --key-file 路径]\n');
    return;
  }
  const dataDir = values['data-dir'];
  const keyFile = values['key-file'];
  if ((dataDir !== undefined || keyFile !== undefined) && (!dataDir || !keyFile || values.config !== undefined)) {
    throw new Error('请指定配置文件，或同时指定数据目录和主密钥文件');
  }
  const result = verifyAudit(dataDir ? { dataDir, keyFile } : configuration(values.config));
  process.stdout.write(`审计校验通过，保留 ${result.records} 条记录，最新序号 ${result.lastSequence}。\n`);
  if (result.anonymousRecords !== undefined) {
    process.stdout.write(`匿名审计校验通过，保留 ${result.anonymousRecords} 条聚合记录，最新链序号 ${result.anonymousLastSequence}。\n`);
  }
  if (result.denialRecords !== undefined) {
    process.stdout.write(`已认证拒绝记录校验通过，保留 ${result.denialRecords} 条聚合记录。\n`);
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`审计校验失败：${error.message}\n`);
  process.exitCode = 1;
}
