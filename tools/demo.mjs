import { randomBytes } from 'node:crypto';
import { mkdtempSync, chmodSync, rmSync, readFileSync, writeFileSync, constants, openSync, closeSync, fstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseConfig } from '../server/config.mjs';
import { initKey } from '../server/store.mjs';
import { createFirstAdmin } from '../server/identity.mjs';
import { startServer } from '../server/service.mjs';
import { startFakeAmt } from './fake-amt.mjs';
import { startFakeRedirection } from './fake-stream.mjs';

const credentialPath = fileURLToPath(new URL('../config/demo.local.json',import.meta.url));

// 只读取本工具的假账号文件。真实服务始终使用交互式管理员命令。
function demoAccount(path) {
  const account = {username:'demo' + randomBytes(4).toString('hex'),password:randomBytes(24).toString('base64url')};
  try {
    writeFileSync(path,JSON.stringify(account) + '\n',{flag:'wx',mode:0o600});
    return account;
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 || (stat.mode & 0o077) || stat.uid !== process.getuid())
      throw new Error('请检查本机演示账号文件的权限。');
    const value = JSON.parse(readFileSync(fd,'utf8'));
    if (!/^demo[a-f0-9]{8}$/.test(value.username) || !/^[a-zA-Z0-9_-]{32}$/.test(value.password))
      throw new Error('本机演示账号文件格式错误。');
    return value;
  } finally { closeSync(fd); }
}
export async function startDemo({port=3010, accountPath=credentialPath, relay={}} = {}) {
  // Darwin 的 Unix socket 路径最多 103 字节，使用短的私有临时目录。
  const temp = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(),'amt-demo-'));
  chmodSync(temp,0o700);
  const localFake = {host:'192.0.2.10',wsmanSocket:join(temp,'w.sock'),redirectionSocket:join(temp,'r.sock')};
  const config = parseConfig({mode:'demo',host:'127.0.0.1',port,allowHttp:true,localFake,relay,
    dataDir:join(temp,'data'),keyFile:join(temp,'master.key'),allowedTargets:[{address:localFake.host,ports:[16992,16994]}]});
  const resources = [];
  let closing;
  function close() {
    return closing ??= (async () => {
      const errors = [];
      for (const resource of resources.reverse()) {
        try { await resource.close(); } catch (error) { errors.push(error); }
      }
      rmSync(temp,{force:true,recursive:true});
      if (errors.length) throw new AggregateError(errors,'演示服务未能正常关闭。');
    })();
  }
  try {
    const account = demoAccount(accountPath);
    initKey(config);
    const username = 'fakeamt', password = randomBytes(32).toString('base64url');
    resources.push(await startFakeAmt({socketPath:localFake.wsmanSocket,username,password}));
    resources.push(await startFakeRedirection({socketPath:localFake.redirectionSocket,username,password}));
    const app = await startServer(config);
    resources.push(app);
    await createFirstAdmin(app.runtime,{...account,displayName:'演示管理员'});
    const device = await app.runtime.devices.create({name:'本地模拟工作站',note:'假 AMT',host:localFake.host,amtUser:username,amtPassword:password});
    return {app,device,close};
  } catch (e) { await close(); throw e; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = process.env.AMT_DEMO_PORT === undefined ? 3010 : Number(process.env.AMT_DEMO_PORT);
  try {
    const demo = await startDemo({port});
    console.log(`SDK 演示页：${demo.app.origin}/sdk/demo/\n本机生成的测试账号位于 ${credentialPath}。首次登录后设置两步验证。\n按 Ctrl+C 关闭本次演示。`);
    process.once('SIGINT',demo.close);
    process.once('SIGTERM',demo.close);
  } catch {
    console.error('本地演示未能启动，请检查端口、依赖和演示账号文件权限。');
    process.exitCode = 1;
  }
}
