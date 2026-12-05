import { launch } from './application.mjs';
import { createDevices } from './devices.mjs';
import { createRelay } from './relay.mjs';
import { parseLegacyRequest } from './legacy-request.mjs';
import { ApiError } from './errors.mjs';

export function startServer(config) {
  return launch(config, runtime => {
    const devices = runtime.devices = createDevices(runtime);
    const relay = createRelay(runtime);
    return {
      start: devices.start,
      async handle(ctx) {
        return await devices.handle(ctx) || await relay.handle(ctx);
      },
      upgrade: relay.upgrade,
      authorizeLegacy(ctx) {
        if (!['/legacy','/legacy/','/legacy/index.html'].includes(ctx.path)) return;
        const {deviceId} = parseLegacyRequest(ctx.query);
        if (deviceId && !runtime.store.state.devices.some(device=>device.id===deviceId))
          throw new ApiError(404,'not_found','没有这台设备。');
      },
      async close() {
        try { await relay.close(); } finally { await devices.close(); }
      }
    };
  });
}
