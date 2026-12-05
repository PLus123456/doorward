import { openStream } from './stream.js';
import { createIder } from './vendored/amt-ider.js';

export function mountMedia({ deviceId, cdrom, floppy }) {
    let reads = 0;
    let capacityWaiter;
    let capacityTimer;

    async function waitForCapacity() {
        while (stream.state !== 'closed' && stream.bufferedAmount > 262144) {
            const ready = await new Promise(resolve => {
                capacityWaiter = resolve;
                capacityTimer = setTimeout(() => {
                    capacityWaiter = undefined;
                    resolve(true);
                }, 30);
            });
            if (!ready) return false;
        }
        return stream.state !== 'closed';
    }

    const ider = createIder({
        cdrom, floppy, waitForCapacity,
        send: bytes => stream.send(bytes),
        onConnected: () => stream.connected(),
        onRead: () => { reads++; },
        fail: message => stream.fail(message),
    });
    const stream = openStream({
        deviceId,
        kind: 'media',
        onReady: ider.start,
        onBytes: ider.receive,
        onClose() {
            clearTimeout(capacityTimer);
            capacityWaiter?.(false);
            ider.close();
        },
        extraStats: () => ({ reads }),
    });

    if ((!cdrom && !floppy) || (cdrom && cdrom.size < 2048) || (floppy && floppy.size < 512)) {
        stream.fail('请选择有效的光盘镜像或软盘镜像。');
    }

    return {
        get state() { return stream.state; },
        onState: stream.onState,
        onStats: stream.onStats,
        close: stream.close,
    };
}
