/**
 * @description Remote Desktop
 * @author Ylian Saint-Hilaire
 * @version v0.0.2g
 * 本项目将 MeshCommander 的 AMT RFB 协议实现改写为独立 ES 模块。
 */
import { ByteQueue, fromBinaryString, textEncoder, toBinaryString } from './bytes.js';
import { comboParts, keyName } from './keys.js';
import { openStream } from './stream.js';
import { ZLIB } from './vendored/zlib.js';

const MAX_PIXELS = 4096 * 2160;
const MAX_BUFFER = MAX_PIXELS * 2 + 65536;
const MAX_TILE_BYTES = 32768;
const MAX_TILE_OUTPUT = 64 * 64 * 3 + 2;

const keysyms = new Map(Object.entries({
    esc: 0xff1b, tab: 0xff09, enter: 0xff0d, del: 0xffff, backspace: 0xff08,
    left: 0xff51, up: 0xff52, right: 0xff53, down: 0xff54, printscreen: 0xff61,
    home: 0xff50, end: 0xff57, pageup: 0xff55, pagedown: 0xff56, insert: 0xff63,
    pause: 0xff13, capslock: 0xffe5, numlock: 0xff7f, scrolllock: 0xff14,
    ctrl: 0xffe3, alt: 0xffe9, shift: 0xffe1, win: 0xffe7,
}));
const rightModifiers = new Map([
    ['ControlRight', 0xffe4], ['AltRight', 0xffea], ['ShiftRight', 0xffe2], ['MetaRight', 0xffe8],
]);

function keysym(key) {
    if (/^f([1-9]|1[0-2])$/.test(key)) return 0xffbd + Number(key.slice(1));
    if (key.length === 1 && key.charCodeAt(0) >= 32 && key.charCodeAt(0) <= 255) {
        return key.charCodeAt(0);
    }
    return keysyms.get(key);
}

function encodeKeyEvents(events) {
    const packet = new Uint8Array(8 * events.length);
    const view = new DataView(packet.buffer);
    events.forEach(([key, down], index) => {
        const offset = index * 8;
        packet[offset] = 4;
        packet[offset + 1] = Number(down);
        view.setUint32(offset + 4, key);
    });
    return packet;
}

function formatPacket(use8Bit) {
    // SetPixelFormat，RGB565 和 RGB332 都是小端像素。
    return use8Bit
        ? Uint8Array.of(0, 0, 0, 0, 8, 8, 0, 1, 0, 7, 0, 7, 0, 3, 5, 2, 0, 0, 0, 0)
        : Uint8Array.of(0, 0, 0, 0, 16, 16, 0, 1, 0, 31, 0, 63, 0, 31, 11, 5, 0, 0, 0, 0);
}

function renderPixels(pixels, rgba, quality) {
    const use8Bit = quality === 'color256';
    for (let index = 0; index < pixels.length; index++) {
        const pixel = pixels[index];
        let r, g, b;
        if (use8Bit) {
            r = ((pixel >> 5) & 7) * 255 / 7;
            g = ((pixel >> 2) & 7) * 255 / 7;
            b = (pixel & 3) * 85;
        } else {
            const red = (pixel >> 11) & 31;
            const green = (pixel >> 5) & 63;
            const blue = pixel & 31;
            r = (red << 3) | (red >> 2);
            g = (green << 2) | (green >> 4);
            b = (blue << 3) | (blue >> 2);
            if (quality === 'gray') r = g = b = (77 * r + 150 * g + 29 * b) >> 8;
        }
        const offset = index * 4;
        rgba[offset] = r;
        rgba[offset + 1] = g;
        rgba[offset + 2] = b;
        rgba[offset + 3] = 255;
    }
}

function decodeTile(data, width, height, bytesPerPixel) {
    const pixels = new Uint16Array(width * height);
    let cursor = 0;
    let painted = 0;
    const byte = () => {
        if (cursor >= data.length) throw new Error('RLE 色块不完整');
        return data[cursor++];
    };
    const color = bytesPerPixel === 2 ? () => byte() | (byte() << 8) : byte;
    const encoding = byte();
    if (encoding === 0) {
        for (let index = 0; index < pixels.length; index++) pixels[index] = color();
    } else if (encoding === 1) {
        pixels.fill(color());
    } else if (encoding < 17) {
        const palette = Uint16Array.from({ length: encoding }, color);
        const bits = encoding === 2 ? 1 : encoding <= 4 ? 2 : 4;
        const mask = (1 << bits) - 1;
        const tight = data.length - cursor < Math.ceil(width * bits / 8) * height;
        const rows = tight ? 1 : height;
        const columns = tight ? pixels.length : width;
        for (let row = 0; row < rows; row++) {
            let packed = 0;
            for (let col = 0; col < columns; col++) {
                const shift = 8 - bits - ((col * bits) % 8);
                if (shift === 8 - bits) packed = byte();
                const index = (packed >> shift) & mask;
                if (index >= palette.length) throw new Error('RLE 调色板索引无效');
                pixels[painted++] = palette[index];
            }
        }
    } else if (encoding >= 128 && encoding !== 129) {
        const palette = Uint16Array.from({ length: encoding - 128 }, color);
        while (painted < pixels.length) {
            const index = palette.length ? byte() : 128;
            const value = palette.length ? palette[index & 127] : color();
            if (value === undefined) throw new Error('RLE 调色板索引无效');
            let run = 1;
            if (index & 128) {
                let extra;
                do {
                    extra = byte();
                    run += extra;
                    if (painted + run > pixels.length) throw new Error('RLE 像素数量无效');
                } while (extra === 255);
            }
            pixels.fill(value, painted, painted + run);
            painted += run;
        }
    } else {
        throw new Error('RLE 色块编码不受支持');
    }
    return pixels;
}

export function openDesktop({ deviceId, canvas, quality = 'color64k', viewOnly = false }) {
    const context = canvas.getContext('2d', { alpha: false });
    const queue = new ByteQueue();
    const held = new Map();
    let stage = 'version';
    let desiredQuality = quality;
    let inflate;
    let width = 0;
    let height = 0;
    let remainingRects = 0;
    let fullRefresh = false;
    let waitingForUpdate = false;
    let refreshTimer;
    let typeTimer;
    let pointerX = 0;
    let pointerY = 0;
    let buttons = 0;

    const stream = openStream({
        deviceId,
        kind: 'desktop',
        onReady() { if (!context) stream.fail('浏览器无法创建远程桌面的画布。'); },
        onBytes(bytes) {
            queue.append(bytes, MAX_BUFFER);
            while (queue.length && stream.state !== 'closed') {
                const consumed = readPacket();
                if (consumed === 0) break;
                queue.consume(consumed);
            }
        },
        onClose() {
            for (const [event, handler] of handlers) canvas.removeEventListener(event, handler);
            clearTimeout(refreshTimer);
            clearInterval(typeTimer);
            context?.clearRect(0, 0, width, height);
        },
        extraStats: () => ({ width, height }),
    });

    function resize(nextWidth, nextHeight) {
        if (!nextWidth || !nextHeight || nextWidth > 8192 || nextHeight > 8192 || nextWidth * nextHeight > MAX_PIXELS) {
            throw new Error('远程桌面尺寸无效');
        }
        width = canvas.width = nextWidth;
        height = canvas.height = nextHeight;
    }

    function refresh(incremental = true) {
        if (stream.state !== 'connected' || waitingForUpdate) return;
        if (desiredQuality !== quality) {
            const use8Bit = desiredQuality === 'color256';
            if (use8Bit !== (quality === 'color256')) stream.send(formatPacket(use8Bit));
            quality = desiredQuality;
            incremental = false;
        }
        const packet = new Uint8Array(10);
        packet[0] = 3;
        packet[1] = Number(incremental);
        const view = new DataView(packet.buffer);
        view.setUint16(6, width);
        view.setUint16(8, height);
        waitingForUpdate = stream.send(packet);
    }

    function finishFrame(incremental = true) {
        stage = 'message';
        waitingForUpdate = false;
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => refresh(incremental), 32);
    }

    function readPacket() {
        const view = queue.view();
        switch (stage) {
            case 'version':
                if (queue.length < 12) return 0;
                if (!/^RFB (?:003\.008|004\.000)\n$/.test(toBinaryString(queue.bytes(0, 12)))) {
                    throw new Error('远程桌面协议版本不受支持');
                }
                stream.send(textEncoder.encode('RFB 003.008\n'));
                stage = 'security';
                return 12;
            case 'security': {
                const length = view.getUint8(0);
                if (length === 0) throw new Error('远程桌面协议未提供安全类型');
                if (queue.length < 1 + length) return 0;
                if (!queue.bytes(1, length).includes(1)) throw new Error('远程桌面安全类型不受支持');
                stream.send(Uint8Array.of(1));
                stage = 'securityResult';
                return 1 + length;
            }
            case 'securityResult':
                if (queue.length < 4) return 0;
                if (view.getUint32(0) !== 0) throw new Error('设备拒绝了远程桌面初始化');
                stream.send(Uint8Array.of(1));
                stage = 'init';
                return 4;
            case 'init': {
                if (queue.length < 24) return 0;
                const nameLength = view.getUint32(20);
                if (nameLength > 65536) throw new Error('远程桌面名称过长');
                if (queue.length < 24 + nameLength) return 0;
                resize(view.getUint16(0), view.getUint16(2));
                quality = desiredQuality;
                stream.send(Uint8Array.of(2, 0, 0, 3, 0, 0, 0, 16, 0, 0, 0, 0, 255, 255, 255, 33));
                stream.send(formatPacket(quality === 'color256'));
                stage = 'message';
                stream.connected();
                refresh(false);
                return 24 + nameLength;
            }
            case 'message':
                return readMessage(view);
            case 'rectangle':
                return readRectangle(view);
        }
    }

    function readMessage(view) {
        switch (view.getUint8(0)) {
            case 0: // FramebufferUpdate
                if (queue.length < 4) return 0;
                remainingRects = view.getUint16(2);
                if (remainingRects > 0) stage = 'rectangle';
                else finishFrame();
                return 4;
            case 2: // Bell
                return 1;
            case 3: { // 剪贴板数据不用回显。
                if (queue.length < 8) return 0;
                const length = view.getUint32(4) + 8;
                if (length > 1048576) throw new Error('剪贴板数据过长');
                return queue.length >= length ? length : 0;
            }
            default:
                throw new Error('远程桌面消息不受支持');
        }
    }

    function readRectangle(view) {
        if (queue.length < 12) return 0;
        const x = view.getUint16(0);
        const y = view.getUint16(2);
        const rectWidth = view.getUint16(4);
        const rectHeight = view.getUint16(6);
        const encoding = view.getInt32(8);
        const bytesPerPixel = quality === 'color256' ? 1 : 2;
        let consumed = 12;

        if (encoding === -223) {
            resize(rectWidth, rectHeight);
            fullRefresh = true;
        } else {
            if (!rectWidth || !rectHeight || x + rectWidth > width || y + rectHeight > height) {
                throw new Error('远程桌面矩形超出画面');
            }
            let pixels;
            if (encoding === 0) {
                consumed += rectWidth * rectHeight * bytesPerPixel;
                if (queue.length < consumed) return 0;
                pixels = new Uint16Array(rectWidth * rectHeight);
                for (let index = 0; index < pixels.length; index++) {
                    const offset = 12 + index * bytesPerPixel;
                    pixels[index] = bytesPerPixel === 1 ? view.getUint8(offset) : view.getUint16(offset, true);
                }
            } else if (encoding === 16) {
                if (queue.length < 16) return 0;
                const length = view.getUint32(12);
                if (length > MAX_TILE_BYTES || rectWidth > 64 || rectHeight > 64) throw new Error('RLE 色块过大');
                consumed = 16 + length;
                if (queue.length < consumed) return 0;
                const input = queue.bytes(16, length);
                const stored = length > 5 && input[0] === 0 && view.getUint16(17, true) === length - 5
                    && (view.getUint16(19, true) ^ (length - 5)) === 65535;
                let tile = input.subarray(5);
                if (!stored) {
                    inflate ??= ZLIB.inflateInit(-15);
                    const output = inflate.inflate(toBinaryString(input), { avail_out: MAX_TILE_OUTPUT });
                    const status = inflate.error;
                    if (!output.length || output.length >= MAX_TILE_OUTPUT || inflate.avail_in !== 0 ||
                        !(status === ZLIB.Z_OK || status === ZLIB.Z_STREAM_END || status === ZLIB.Z_BUF_ERROR)) {
                        throw new Error('RLE 压缩数据无效');
                    }
                    if (status === ZLIB.Z_STREAM_END) inflate.inflateReset(-15);
                    tile = fromBinaryString(output);
                }
                pixels = decodeTile(tile, rectWidth, rectHeight, bytesPerPixel);
            } else {
                throw new Error('远程桌面编码不受支持');
            }
            const image = context.createImageData(rectWidth, rectHeight);
            renderPixels(pixels, image.data, quality);
            context.putImageData(image, x, y);
        }
        if (--remainingRects === 0) {
            finishFrame(!fullRefresh);
            fullRefresh = false;
        }
        return consumed;
    }

    function canControl() { return stream.state === 'connected' && !viewOnly; }

    function sendKeys(combo) {
        if (!canControl()) return;
        const keys = comboParts(combo).map(keysym);
        if (!keys.length || keys.includes(undefined)) return;
        const pressed = keys.map(key => [key, true]);
        const released = keys.reverse().map(key => [key, false]);
        stream.send(encodeKeyEvents([...pressed, ...released]));
    }

    function typeText(text) {
        if (!canControl()) return;
        clearInterval(typeTimer);
        const characters = text.replace(/\r\n/g, '\n')[Symbol.iterator]();
        // 逐字发送按下和释放事件，避免 BIOS 的键盘缓冲区溢出。
        typeTimer = setInterval(() => {
            const { value, done } = characters.next();
            if (done || !canControl()) {
                clearInterval(typeTimer);
                return;
            }
            const key = value === '\n' || value === '\r' ? keysym('enter') : value === '\t' ? keysym('tab') : keysym(value);
            if (key !== undefined) stream.send(encodeKeyEvents([[key, true], [key, false]]));
        }, 20);
    }

    function keyDown(event) {
        if (event.isComposing || !canControl()) return;
        const id = event.code || event.key;
        const name = event.key.length === 1 ? event.key : keyName(event.key);
        const key = held.get(id) ?? rightModifiers.get(event.code) ?? keysym(name);
        if (key === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        if (!held.has(id) || event.repeat) stream.send(encodeKeyEvents([[key, true]]));
        held.set(id, key);
    }

    function keyUp(event) {
        const id = event.code || event.key;
        const key = held.get(id);
        if (key === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        held.delete(id);
        if (canControl()) stream.send(encodeKeyEvents([[key, false]]));
    }

    function sendPointer(mask) {
        const packet = Uint8Array.of(5, mask, 0, 0, 0, 0);
        const view = new DataView(packet.buffer);
        view.setUint16(2, pointerX);
        view.setUint16(4, pointerY);
        stream.send(packet);
    }

    function locatePointer(event) {
        const bounds = canvas.getBoundingClientRect();
        if (!bounds.width || !bounds.height) return false;
        pointerX = Math.floor(Math.max(0, Math.min(width - 1, (event.clientX - bounds.left) * width / bounds.width)));
        pointerY = Math.floor(Math.max(0, Math.min(height - 1, (event.clientY - bounds.top) * height / bounds.height)));
        return true;
    }

    function pointer(event) {
        if (!canControl() || !locatePointer(event)) return;
        if (event.type === 'pointerdown') {
            canvas.focus({ preventScroll: true });
            try { canvas.setPointerCapture?.(event.pointerId); } catch { /* 合成事件没有活动指针。 */ }
        }
        event.preventDefault();
        buttons = (event.buttons & 1) | ((event.buttons & 2) << 1) | ((event.buttons & 4) >> 1);
        sendPointer(buttons);
    }

    function wheel(event) {
        if (!canControl() || !event.deltaY || !locatePointer(event)) return;
        event.preventDefault();
        sendPointer(buttons | (event.deltaY < 0 ? 8 : 16));
        sendPointer(buttons);
    }

    function releasePointer() {
        if (buttons && canControl()) sendPointer(0);
        buttons = 0;
    }

    function releaseInput() {
        if (held.size && canControl()) {
            stream.send(encodeKeyEvents([...held.values()].reverse().map(key => [key, false])));
        }
        held.clear();
        releasePointer();
    }

    function pointerLeave(event) {
        if (!canvas.hasPointerCapture?.(event.pointerId)) releasePointer();
    }

    function contextMenu(event) { if (canControl()) event.preventDefault(); }

    const handlers = [
        ['keydown', keyDown], ['keyup', keyUp], ['blur', releaseInput],
        ['pointerdown', pointer], ['pointermove', pointer], ['pointerup', pointer],
        ['pointercancel', releasePointer], ['lostpointercapture', releasePointer],
        ['pointerleave', pointerLeave], ['contextmenu', contextMenu], ['wheel', wheel, { passive: false }],
    ];
    for (const [event, handler, options] of handlers) canvas.addEventListener(event, handler, options);

    return {
        get state() { return stream.state; },
        get quality() { return quality; },
        get viewOnly() { return viewOnly; },
        onState: stream.onState,
        onStats: stream.onStats,
        submitConsentCode: stream.submitConsentCode,
        cancelConsent() { if (stream.state === 'consent') stream.close(); },
        sendCtrlAltDel() { sendKeys('ctrl+alt+del'); },
        sendKeys,
        typeText,
        setQuality(value) {
            if (!['color64k', 'color256', 'gray'].includes(value) || stream.state === 'closed') return;
            desiredQuality = value;
            if (stream.state !== 'connected') quality = desiredQuality;
            else if (!waitingForUpdate) refresh(false);
        },
        setViewOnly(value) {
            if (value && !viewOnly) {
                clearInterval(typeTimer);
                releaseInput();
            }
            viewOnly = value;
        },
        screenshot() {
            return new Promise((resolve, reject) => canvas.toBlob(blob => {
                if (blob) resolve(blob);
                else reject(new Error('无法生成截图。'));
            }, 'image/png'));
        },
        close() {
            releaseInput();
            stream.close();
        },
    };
}
