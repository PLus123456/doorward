#!/usr/bin/env node
import { stdin, stdout } from 'node:process';
import { lstatSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { openAudit } from '../server/audit.mjs';
import { loadConfig } from '../server/config.mjs';
import { ApiError } from '../server/errors.mjs';
import { createFirstAdmin } from '../server/identity.mjs';
import { createLocalAdmin, recoverLocalUser } from '../server/identity-recovery.mjs';
import { initKey, isSystemdCredential, openStore } from '../server/store.mjs';

const usage = `用法：
  node tools/admin.mjs init <配置路径> <用户名> [显示名]
  node tools/admin.mjs create-admin <配置路径> <用户名> [显示名]
  node tools/admin.mjs unlock <配置路径> <用户名> [来源 IP]
  node tools/admin.mjs reset-password <配置路径> <用户名>
  node tools/admin.mjs reset-totp <配置路径> <用户名>`;

const operations = new Map([
  ['init', '管理员已创建。首次登录后按系统设置开启两步验证。'],
  ['create-admin', '管理员已创建。首次登录后按系统设置开启两步验证。'],
  ['unlock', '账号关联的登录计数已清除。'],
  ['reset-password', '密码已重置。请重新登录。'],
  ['reset-totp', '两步验证已重置。请重新登录。'],
]);

async function readPassword() {
  const muted = new Writable({ write(_bytes, _encoding, done) { done(); } });
  const terminal = createInterface({ input: stdin, output: muted, terminal: true, historySize: 0 });
  const interrupted = new AbortController();
  terminal.once('close', () => interrupted.abort());
  terminal.on('SIGINT', () => terminal.close());
  try {
    stdout.write('请输入密码：');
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

function assertLocalOperator(config, operation) {
  const uid = process.geteuid();
  if (operation !== 'init' && uid !== 0) {
    const credential = process.env.CREDENTIALS_DIRECTORY && lstatSync(config.keyFile, { throwIfNoEntry: false });
    if (!credential || !isSystemdCredential(config.keyFile, credential)) {
      throw new ApiError(403, 'forbidden', '请由 root 在服务器本机执行恢复命令，或由 root 通过 systemd 授权专用服务账户执行。');
    }
  }
  const data = lstatSync(config.dataDir, { throwIfNoEntry: false });
  if (data && data.uid !== uid) {
    throw new ApiError(403, 'forbidden', '请以数据目录所属的服务账户执行。正式部署请使用运维文档中的 systemd 命令。');
  }
}

async function main(args) {
  if (args[0] === '--help' || args[0] === '-h') {
    stdout.write(`${usage}\n请先停止服务。需要设置密码时在交互终端输入。\n`);
    return;
  }
  // 兼容首轮管理员命令省略 init 的形式。
  const operation = operations.has(args[0]) ? args.shift() : 'init';
  const [path, username, argument, ...extra] = args;
  const needsPassword = ['init', 'create-admin', 'reset-password'].includes(operation);
  if (!path || !username || extra.length || (operation.startsWith('reset-') && argument !== undefined)) {
    throw new ApiError(422, 'validation', usage);
  }
  if (needsPassword && (!stdin.isTTY || !stdout.isTTY)) {
    throw new ApiError(422, 'validation', '请在交互式终端中输入密码。');
  }
  const config = loadConfig(path);
  assertLocalOperator(config, operation);
  if (operation === 'init') initKey(config);
  const store = openStore(config);
  let audit;
  try {
    if (operation === 'init' && store.state.users.length) {
      throw new ApiError(409, 'duplicate', '已创建过首个管理员。');
    }
    audit = openAudit(config, store);
    if (operation === 'init') {
      const password = await readPassword();
      await createFirstAdmin({ store, audit }, { username, displayName: argument, password });
    } else if (operation === 'create-admin') {
      await createLocalAdmin({ store, audit }, { username, displayName: argument }, readPassword);
    } else {
      await recoverLocalUser({ store, audit }, operation, username, argument, readPassword);
    }
  } finally {
    try { audit?.close(); } finally { store.close(); }
  }
  stdout.write(`${operations.get(operation)}\n`);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof ApiError ? error.message : error.name === 'AbortError'
    ? '已取消本地账号操作。' : '无法执行本地账号操作，请检查配置、数据目录权限和服务是否已停止。';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
