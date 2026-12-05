#!/usr/bin/env node
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { openAudit } from '../server/audit.mjs';
import { loadConfig } from '../server/config.mjs';
import { ApiError } from '../server/errors.mjs';
import { createFirstAdmin } from '../server/identity.mjs';
import { initKey, openStore } from '../server/store.mjs';

const usage = '用法：node tools/admin.mjs <配置路径> <用户名> [显示名]';

async function readPassword() {
  const muted = new Writable({ write(_bytes, _encoding, done) { done(); } });
  const terminal = createInterface({ input: stdin, output: muted, terminal: true, historySize: 0 });
  const interrupted = new AbortController();
  terminal.once('close', () => interrupted.abort());
  terminal.on('SIGINT', () => terminal.close());
  try {
    stdout.write('管理员密码：');
    const password = await terminal.question('', { signal: interrupted.signal });
    stdout.write('\n再次输入：');
    const confirmation = await terminal.question('', { signal: interrupted.signal });
    if (password !== confirmation) throw new ApiError(422, 'validation', '两次输入的密码不一致。');
    return password;
  } finally {
    terminal.close();
    stdout.write('\n');
  }
}

async function main([path, username, displayName, ...extra]) {
  if (path === '--help') {
    stdout.write(`${usage}\n请先停止服务，再在服务器终端内运行。\n`);
    return;
  }
  if (!path || !username || extra.length) throw new ApiError(422, 'validation', usage);
  if (!stdin.isTTY || !stdout.isTTY) throw new ApiError(422, 'validation', '请在交互式终端中输入密码。');
  const config = loadConfig(path);
  initKey(config);
  const store = openStore(config);
  let audit;
  try {
    if (store.state.users.length) throw new ApiError(409, 'duplicate', '已创建过首个管理员。');
    audit = openAudit(config, store);
    const password = await readPassword();
    await createFirstAdmin({ store, audit }, { username, displayName, password });
    stdout.write('管理员已创建。首次登录后设置两步验证。\n');
  } finally {
    try { audit?.close(); } finally { store.close(); }
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof ApiError ? error.message : error.name === 'AbortError'
    ? '已取消创建管理员。' : '无法创建管理员，请检查配置、数据目录权限和服务是否已停止。';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
