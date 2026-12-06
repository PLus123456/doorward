import { existsSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { logOperationalEvent, StartupError } from './ops-log.mjs';
import { startServer } from './service.mjs';

export { startServer };

export async function run() {
  let config;
  try {
    config = loadConfig(process.argv[2]);
  } catch (error) {
    throw new StartupError('config_load', error);
  }
  const app = await startServer(config);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await app.close();
      logOperationalEvent('service.stop');
    } catch (error) {
      logOperationalEvent('service.stop_failed', { error });
      process.exitCode = 1;
    } finally {
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
    }
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  logOperationalEvent('service.start', { port: app.server.address()?.port });
}
if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  run().catch(error => {
    logOperationalEvent('service.start_failed', { error });
    process.exitCode = 1;
  });
}
