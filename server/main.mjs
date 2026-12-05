import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { launch } from './application.mjs';

export async function startServer(config) {
  return launch(config);
}

export async function run() {
  const app = await startServer(loadConfig(process.argv[2]));
  console.log(`控制台已启动：${app.origin}`);
  const stop = () => app.close().catch(() => { process.exitCode = 1; });
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  run().catch(() => {
    console.error('服务未能启动，请检查配置、数据目录、主密钥和监听地址。');
    process.exitCode = 1;
  });
}
