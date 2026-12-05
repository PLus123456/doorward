/**
* @description IDER Handling Module
* @author Ylian Saint-Hilaire
* @version v0.0.2
* 本项目将 MeshCommander 的 IDE-R 实现改成独立模块，保留 SCSI 响应并按扇区读取本地文件。
*/

import { fromBinaryString, toBinaryString } from '../bytes.js';

const ReadShort = (value, offset) => value.charCodeAt(offset) * 256 + value.charCodeAt(offset + 1);
const ReadShortX = (value, offset) => value.charCodeAt(offset) + value.charCodeAt(offset + 1) * 256;
const ReadInt = (value, offset) => ReadShort(value, offset) * 65536 + ReadShort(value, offset + 2);
const ReadIntX = (value, offset) => ReadShortX(value, offset) + ReadShortX(value, offset + 2) * 65536;
const ShortToStrX = value => String.fromCharCode(value & 255, (value >>> 8) & 255);
const IntToStrX = value => ShortToStrX(value) + ShortToStrX(value >>> 16);
const IntToStr = value => String.fromCharCode((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);

export function createIder({ cdrom, floppy, send, waitForCapacity, onConnected, onRead, fail }) {
    const devices = new Map([
        [0xa0, { file: floppy, blockSize: 512, ready: false }],
        [0xb0, { file: cdrom, blockSize: 2048, ready: false }],
    ]);
    const readQueue = [];
    let reading = false;
    let resetPending = false;
    let closed = false;
    let bufferSize = 0;
    let inSequence = 0;
    let outSequence = 0;
    let acc = '';

    // Mode Sense
    var IDE_ModeSence_LS120Disk_Page_Array = String.fromCharCode(0x00, 0x26, 0x31, 0x80, 0x00, 0x00, 0x00, 0x00, 0x05, 0x1E, 0x10, 0xA9, 0x08, 0x20, 0x02, 0x00, 0x03, 0xC3, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x28, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xD0, 0x00, 0x00);
    var IDE_ModeSence_3F_LS120_Array = String.fromCharCode(0x00, 0x5c, 0x24, 0x80, 0x00, 0x00, 0x00, 0x00, 0x01, 0x0a, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03, 0x16, 0x00, 0xa0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xa0, 0x00, 0x00, 0x00, 0x05, 0x1E, 0x10, 0xA9, 0x08, 0x20, 0x02, 0x00, 0x03, 0xC3, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x28, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xD0, 0x00, 0x00, 0x08, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0b, 0x06, 0x00, 0x00, 0x00, 0x11, 0x24, 0x31);
    var IDE_ModeSence_FloppyDisk_Page_Array = String.fromCharCode(0x00, 0x26, 0x24, 0x80, 0x00, 0x00, 0x00, 0x00, 0x05, 0x1E, 0x04, 0xB0, 0x02, 0x12, 0x02, 0x00, 0x00, 0x50, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x28, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xD0, 0x00, 0x00);
    var IDE_ModeSence_3F_Floppy_Array = String.fromCharCode(0x00, 0x5c, 0x24, 0x80, 0x00, 0x00, 0x00, 0x00, 0x01, 0x0a, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03, 0x16, 0x00, 0xa0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xa0, 0x00, 0x00, 0x00, 0x05, 0x1e, 0x04, 0xb0, 0x02, 0x12, 0x02, 0x00, 0x00, 0x50, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x28, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xd0, 0x00, 0x00, 0x08, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0b, 0x06, 0x00, 0x00, 0x00, 0x11, 0x24, 0x31);
    var IDE_ModeSence_CD_1A_Array = String.fromCharCode(0x00, 0x12, 0x01, 0x80, 0x00, 0x00, 0x00, 0x00, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00);
    var IDE_ModeSence_CD_1D_Array = String.fromCharCode(0x00, 0x12, 0x01, 0x80, 0x00, 0x00, 0x00, 0x00, 0x1D, 0x0A, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00);
    var IDE_ModeSence_CD_2A_Array = String.fromCharCode(0x00, 0x20, 0x01, 0x80, 0x00, 0x00, 0x00, 0x00, 0x2a, 0x18, 0x00, 0x00, 0x00, 0x00, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00);
    var IDE_ModeSence_3F_CD_Array = String.fromCharCode(0x00, 0x28, 0x01, 0x80, 0x00, 0x00, 0x00, 0x00, 0x01, 0x06, 0x00, 0xff, 0x00, 0x00, 0x00, 0x00, 0x2a, 0x18, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00);

    // 0x46 constant data
    var IDE_CD_ConfigArrayProfileList = String.fromCharCode(0x00, 0x00, 0x03, 0x04, 0x00, 0x08, 0x01, 0x00);
    var IDE_CD_ConfigArrayCore = String.fromCharCode(0x00, 0x01, 0x03, 0x04, 0x00, 0x00, 0x00, 0x02);
    var IDE_CD_Morphing = String.fromCharCode(0x00, 0x02, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00);
    var IDE_CD_ConfigArrayRemovable = String.fromCharCode(0x00, 0x03, 0x03, 0x04, 0x29, 0x00, 0x00, 0x02);
    var IDE_CD_ConfigArrayRandom = String.fromCharCode(0x00, 0x10, 0x01, 0x08, 0x00, 0x00, 0x08, 0x00, 0x00, 0x01, 0x00, 0x00);
    var IDE_CD_Read = String.fromCharCode(0x00, 0x1E, 0x03, 0x00);
    var IDE_CD_PowerManagement = String.fromCharCode(0x01, 0x00, 0x03, 0x00);
    var IDE_CD_Timeout = String.fromCharCode(0x01, 0x05, 0x03, 0x00);

    // 0x01 constant data
    var IDE_ModeSence_FloppyError_Recovery_Array = String.fromCharCode(0x00, 0x12, 0x24, 0x80, 0x00, 0x00, 0x00, 0x00, 0x01, 0x0A, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00);
    var IDE_ModeSence_Ls120Error_Recovery_Array = String.fromCharCode(0x00, 0x12, 0x31, 0x80, 0x00, 0x00, 0x00, 0x00, 0x01, 0x0A, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00);
    var IDE_ModeSence_CDError_Recovery_Array = String.fromCharCode(0x00, 0x0E, 0x01, 0x80, 0x00, 0x00, 0x00, 0x00, 0x01, 0x06, 0x00, 0xFF, 0x00, 0x00, 0x00, 0x00);

    // CD info and performance
    var RD_CD_Performance = String.fromCharCode(0x00, 0x00, 0x00, 0x04, 0x02, 0x00, 0x00, 0x00);


    function sendCommand(command, data = '', complete = false, dma = false) {
        if (closed) return false;
        const flags = (complete ? 2 : 0) | (dma ? 1 : 0);
        const header = String.fromCharCode(command, 0, 0, flags) + IntToStrX(outSequence++);
        return send(fromBinaryString(header + data));
    }

    function sendEnd(device, sense = 0, asc = 0, asq = 0) {
        const registers = sense === 0
            ? String.fromCharCode(0xc5, 0, 3, 0, 0, 0, device, 0x50, 0, 0, 0)
            : String.fromCharCode(0x87, sense << 4, 3, 0, 0, 0, device, 0x51, sense, asc, asq);
        sendCommand(0x51, '\0'.repeat(12) + registers, true);
    }

    function sendDataToHost(device, complete, data, dma) {
        const dmaLength = dma ? 0 : data.length;
        const header = '\0' + ShortToStrX(data.length) + String.fromCharCode(0, dma ? 0xb4 : 0xb5, 0, 2, 0)
            + ShortToStrX(dmaLength) + String.fromCharCode(device, 0x58);
        const tail = complete ? String.fromCharCode(0x85, 0, 3, 0, 0, 0, device, 0x50, 0, 0, 0, 0, 0, 0) : '\0'.repeat(14);
        return sendCommand(0x54, header + tail + data, complete, dma);
    }

    function enable() {
        // 打开后直接向主机提供只读媒体，和 AMT 的启动顺序设置无关。
        sendCommand(0x48, String.fromCharCode(3) + IntToStrX(0x19));
    }

    function packetLength(command) {
        switch (command) {
            case 0x41: return acc.length >= 30 ? 30 + acc.charCodeAt(29) : 30;
            case 0x43: case 0x44: case 0x45: case 0x4b: return 8;
            case 0x46: return 9;
            case 0x49: return 13;
            case 0x4a: return 11;
            case 0x50: return 28;
            case 0x53: return acc.length >= 14 ? 14 + ReadShortX(acc, 9) : 14;
            default: throw new Error('镜像协议命令无效');
        }
    }

    function receive(bytes) {
        acc += toBinaryString(bytes);
        if (acc.length > 262144) throw new Error('镜像协议数据过大');
        while (!closed && acc.length >= 8) {
            const command = acc.charCodeAt(0);
            const length = packetLength(command);
            if (acc.length < length) return;
            if (ReadIntX(acc, 4) !== inSequence) throw new Error('镜像协议序号无效');
            inSequence = (inSequence + 1) >>> 0;
            if (!bufferSize && command !== 0x41) throw new Error('镜像协议尚未初始化');
            handlePacket(command);
            if (!closed) acc = acc.substring(length);
        }
    }

    function handlePacket(command) {
        switch (command) {
            case 0x41: { // OPEN_SESSION
                const readSize = ReadShortX(acc, 16);
                const writeSize = ReadShortX(acc, 18);
                if (bufferSize || acc.charCodeAt(21) !== 0 || readSize < 1 || readSize > 8192 || writeSize > 8192) {
                    throw new Error('镜像协议缓冲区无效');
                }
                bufferSize = readSize;
                enable();
                break;
            }
            case 0x43: fail('设备已卸载镜像。'); break;
            case 0x44: sendCommand(0x45); break;
            case 0x46:
                if (reading) resetPending = true;
                else sendCommand(0x47);
                break;
            case 0x49: {
                const type = acc.charCodeAt(8);
                const value = ReadIntX(acc, 9);
                if (type === 1 && (value & 1)) enable();
                if ((type === 2 && (value & 2)) || (type === 3 && value === 1)) onConnected();
                if (type === 3 && value !== 1) fail('设备拒绝挂载镜像。');
                break;
            }
            case 0x50: {
                const flags = acc.charCodeAt(14);
                handleSCSI((flags & 0x10) ? 0xb0 : 0xa0, acc.substring(16, 28), acc.charCodeAt(9), flags);
                break;
            }
            case 0x53:
                sendEnd(acc.charCodeAt(12), 0x07, 0x27);
                break;
        }
    }

    const cdFeatures = [
        [0x00, IDE_CD_ConfigArrayProfileList],
        [0x01, IDE_CD_ConfigArrayCore],
        [0x02, IDE_CD_Morphing],
        [0x03, IDE_CD_ConfigArrayRemovable],
        [0x10, IDE_CD_ConfigArrayRandom],
        [0x1e, IDE_CD_Read],
        [0x100, IDE_CD_PowerManagement],
        [0x105, IDE_CD_Timeout],
    ];

    const cdModePages = new Map([
        [0x01, IDE_ModeSence_CDError_Recovery_Array],
        [0x1a, IDE_ModeSence_CD_1A_Array],
        [0x1d, IDE_ModeSence_CD_1D_Array],
        [0x2a, IDE_ModeSence_CD_2A_Array],
        [0x3f, IDE_ModeSence_3F_CD_Array],
    ]);

    function handleSCSI(dev, cdb, featureRegister, deviceFlags) {
        const device = devices.get(dev);
        const { file, blockSize } = device;
        const blocks = Math.floor((file?.size ?? 0) / blockSize);
        const isCdrom = dev === 0xb0;
        const dma = featureRegister & 1;
        const sendData = value => sendDataToHost(dev, true, value, dma);
        switch (cdb.charCodeAt(0)) {
            case 0x00: // TEST_UNIT_READY
                if (!file) { sendEnd(dev, 0x02, 0x3a); break; }
                if (!device.ready) {
                    device.ready = true;
                    sendEnd(dev, 0x06, 0x28);
                } else sendEnd(dev);
                break;
            case 0x08: { // READ_6
                const lba = ((cdb.charCodeAt(1) & 31) << 16) + ReadShort(cdb, 2);
                sendDiskData(dev, lba, cdb.charCodeAt(4) || 256, dma);
                break;
            }
            case 0x0a: // WRITE_6
            case 0x2a: // WRITE_10
            case 0x2e: // WRITE_AND_VERIFY
                sendEnd(dev, 0x07, 0x27); // 镜像只读。
                break;
            case 0x1a: // MODE_SENSE_6
                if (cdb.charCodeAt(2) !== 0x3f || cdb.charCodeAt(3) !== 0) sendEnd(dev, 0x05, 0x24);
                else if (!file) sendEnd(dev, 0x02, 0x3a);
                else sendData(String.fromCharCode(0, isCdrom ? 5 : 0, 0x80, 0));
                break;
            case 0x1b: // START_STOP
                sendEnd(dev);
                break;
            case 0x1e: // ALLOW_MEDIUM_REMOVAL
                if (file) sendEnd(dev);
                else sendEnd(dev, 0x02, 0x3a);
                break;
            case 0x23: // READ_FORMAT_CAPACITIES
                if (!blocks) sendEnd(dev, 0x05, 0x24);
                else {
                    const data = IntToStr(8) + IntToStr(blocks) + String.fromCharCode(2, 0, blockSize >> 8, 0);
                    sendData(data.slice(0, ReadShort(cdb, 7)));
                }
                break;
            case 0x25: // READ_CAPACITY
                if (!blocks) sendEnd(dev, 0x02, 0x3a);
                else sendDataToHost(deviceFlags, true, IntToStr(blocks - 1) + IntToStr(blockSize), dma);
                break;
            case 0x28: // READ_10
                sendDiskData(dev, ReadInt(cdb, 2), ReadShort(cdb, 7), dma);
                break;
            case 0x43: { // READ_TOC
                if (!isCdrom) { sendEnd(dev, 0x05, 0x20); break; }
                const msf = cdb.charCodeAt(1) & 2;
                const format = (cdb.charCodeAt(2) & 7) || cdb.charCodeAt(9) >> 6;
                if (format === 1) {
                    sendData(String.fromCharCode(0, 0x0a, 1, 1, 0, 0x14, 1, 0, 0, 0, 0, 0));
                } else if (format === 0) {
                    const toc = String.fromCharCode(0, 0x12, 1, 1, 0, 0x14, 1, 0, 0, 0, msf ? 2 : 0, 0, 0, 0x14, 0xaa, 0);
                    sendData(toc + String.fromCharCode(0, 0, msf ? 0x34 : 0, msf ? 0x13 : 0));
                } else sendEnd(dev, 0x05, 0x24);
                break;
            }
            case 0x46: { // GET_CONFIGURATION
                const allocation = ReadShort(cdb, 7);
                if (!allocation) { sendData(IntToStr(0x003c) + IntToStr(0x0008)); break; }
                const first = ReadShort(cdb, 2);
                const sendAll = cdb.charCodeAt(1) !== 2;
                let result = IntToStr(0x0008);
                for (const [code, data] of cdFeatures) {
                    if (first === code || (sendAll && first < code)) result += data;
                }
                sendData((IntToStr(result.length) + result).slice(0, allocation));
                break;
            }
            case 0x4a: // GET_EVENT_STATUS_NOTIFICATION
                if (cdb.charCodeAt(1) !== 1 && cdb.charCodeAt(4) !== 0x10) sendEnd(dev, 0x05, 0x26, 1);
                else sendData(String.fromCharCode(0, file ? 2 : 0, 0x80, 0));
                break;
            case 0x5a: { // MODE_SENSE_10
                const allocation = ReadShort(cdb, 7);
                if (!allocation) { sendData(IntToStr(0x003c) + IntToStr(0x0008)); break; }
                const page = cdb.charCodeAt(2) & 0x3f;
                const ls120 = blocks > 0xb40;
                let data = cdModePages.get(page);
                if (!isCdrom) {
                    switch (page) {
                        case 0x01: data = ls120 ? IDE_ModeSence_Ls120Error_Recovery_Array : IDE_ModeSence_FloppyError_Recovery_Array; break;
                        case 0x05: data = ls120 ? IDE_ModeSence_LS120Disk_Page_Array : IDE_ModeSence_FloppyDisk_Page_Array; break;
                        case 0x3f: data = ls120 ? IDE_ModeSence_3F_LS120_Array : IDE_ModeSence_3F_Floppy_Array; break;
                        default: data = undefined;
                    }
                }
                if (data === undefined) sendEnd(dev, 0x05, 0x20);
                else sendData(data.slice(0, allocation));
                break;
            }
            case 0xac: // GET_PERFORMANCE
                sendData(RD_CD_Performance);
                break;
            default:
                sendEnd(dev, 0x05, 0x20);
        }
    }

    function sendDiskData(device, lba, count, dma) {
        const { file: media, blockSize: sectorSize } = devices.get(device);
        const blocks = Math.floor((media?.size ?? 0) / sectorSize);
        if (!media) {
            sendEnd(device, 0x02, 0x3a);
            return;
        }
        if (lba + count > blocks) {
            sendEnd(device, 0x05, 0x21);
            return;
        }
        if (count === 0) {
            sendEnd(device);
            return;
        }
        if (readQueue.length >= 128) {
            fail('设备的镜像读取请求过多。');
            return;
        }
        onRead();
        readQueue.push({ media, device, position: lba * sectorSize, remaining: count * sectorSize, dma });
        if (!reading) void pump();
    }

    async function pump() {
        reading = true;
        try {
            while (!closed && readQueue.length) {
                const request = readQueue.shift();
                while (!closed && request.remaining && !resetPending) {
                    const length = Math.min(bufferSize, request.remaining);
                    if (!(await waitForCapacity())) return;
                    const bytes = await request.media.slice(request.position, request.position + length).arrayBuffer();
                    if (closed || resetPending) break;
                    if (bytes.byteLength !== length) throw new Error('镜像文件读取不完整');
                    request.position += length;
                    request.remaining -= length;
                    if (!sendDataToHost(request.device, request.remaining === 0, toBinaryString(new Uint8Array(bytes)), request.dma)) return;
                }
                if (resetPending && !closed) {
                    resetPending = false;
                    readQueue.length = 0;
                    sendCommand(0x47);
                }
            }
        } catch {
            if (!closed) fail('读取本地镜像文件失败。');
        } finally {
            reading = false;
        }
    }

    return {
        start() { sendCommand(0x40, ShortToStrX(30000) + ShortToStrX(0) + ShortToStrX(20000) + IntToStrX(1)); },
        receive,
        close() {
            closed = true;
            devices.clear();
            readQueue.length = 0;
            acc = '';
        },
    };
}
