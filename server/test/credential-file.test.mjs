import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readPrivateFile } from '../store.mjs';

test('设置凭据环境变量不能将普通目录内的 0440 文件当成服务凭据', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'amt-credential-'));
  const original = process.env.CREDENTIALS_DIRECTORY;
  t.after(() => {
    if (original === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = original;
    rmSync(directory, { recursive: true, force: true });
  });
  const file = join(directory, 'master.key');
  writeFileSync(file, Buffer.alloc(32), { mode: 0o600 });
  process.env.CREDENTIALS_DIRECTORY = directory;
  for (const mode of [0o600, 0o400]) {
    chmodSync(file, mode);
    assert.equal(readPrivateFile(file, { key: true }).length, 32);
  }
  chmodSync(file, 0o440);
  assert.throws(() => readPrivateFile(file, { key: true }), /主密钥权限/);
  assert.throws(() => readPrivateFile(file), /数据文件必须/);
});
