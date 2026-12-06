import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { isAbsolute } from 'node:path';
import tls from 'node:tls';

const startPackets = {
  desktop: Buffer.from([0x10, 1, 0, 0, 0x4b, 0x56, 0x4d, 0x52]),
  terminal: Buffer.from([0x10, 0, 0, 0, 0x53, 0x4f, 0x4c, 0x20]),
  media: Buffer.from([0x10, 0, 0, 0, 0x49, 0x44, 0x45, 0x52]),
};
const rfbVersion = Buffer.from('RFB 003.008\n');
const redirectionPath = Buffer.from('/RedirectionService');
const invalid = new Error('invalid_stream_data');

function digestPacket(type, fields = []) {
  const parts = [];
  let size = 0;
  for (const field of fields) {
    if (field.length > 255) throw invalid;
    parts.push(Buffer.from([field.length]), field);
    size += 1 + field.length;
  }
  const header = Buffer.from([0x13, 0, 0, 0, type, 0, 0, 0, 0]);
  header.writeUInt32LE(size, 5);
  return Buffer.concat([header, ...parts]);
}

function challengeFields(packet) {
  const fields = [];
  let offset = 9;
  for (let i = 0; i < 3; i++) {
    const length = packet[offset];
    if (!length || offset + 1 + length > packet.length) throw invalid;
    fields.push(packet.subarray(offset + 1, offset + 1 + length));
    offset += 1 + length;
  }
  if (offset !== packet.length || fields[2].toString('ascii') !== 'auth') throw invalid;
  return fields;
}

function md5(...parts) {
  const hash = createHash('md5');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
}

function desktopFrameLength(frame) {
  switch (frame[0]) {
    case 0: return 20; // SetPixelFormat
    case 2: { // SetEncodings
      if (frame.length < 4 || frame.readUInt16BE(2) > 256) throw invalid;
      return 4 + 4 * frame.readUInt16BE(2);
    }
    case 3: return 10; // FramebufferUpdateRequest
    case 4: return 8; // KeyEvent
    case 5: return 6; // PointerEvent
    default: throw invalid;
  }
}

function mediaFrameLength(frame) {
  switch (frame[0]) {
    case 0x40: return 18; // OpenSession
    case 0x42: // CloseSession
    case 0x44: // KeepAlivePing
    case 0x45: // KeepAlivePong
    case 0x47: // ResetOccurredResponse
    case 0x4b: return 8; // Heartbeat
    case 0x48: { // DisableEnableFeatures
      if (frame[8] === 3) return 13;
      if (frame[8] === 1 || frame[8] === 2) return 9;
      throw invalid;
    }
    case 0x51: return 31; // CommandEndResponse
    case 0x54: { // DataToHost
      if (frame.length < 11 || frame.readUInt16LE(9) > 8192) throw invalid;
      return 34 + frame.readUInt16LE(9);
    }
    default: throw invalid;
  }
}

function mediaReplyLength(frame) {
  if (frame.length < 8) return 0;
  switch (frame[0]) {
    case 0x41: return frame.length < 30 ? 0 : 30 + frame[29]; // OpenSessionReply
    case 0x43: // CloseSessionReply
    case 0x44: // KeepAlivePing
    case 0x45: // KeepAlivePong
    case 0x4b: return 8; // Heartbeat
    case 0x46: return 9; // ResetOccurred
    case 0x49: return 13; // StatusData
    case 0x4a: return 11; // ErrorOccurred
    case 0x50: return 28; // CommandWritten
    case 0x53: return frame.length < 14 ? 0 : 14 + frame.readUInt16LE(9); // DataFromHost
    default: throw invalid;
  }
}

function dial(target) {
  const family = net.isIP(target.host);
  if (!family) throw invalid;
  if (target.socketPath !== undefined) {
    if (target.tls || !isAbsolute(target.socketPath)) throw invalid;
    return net.createConnection({ path: target.socketPath });
  }
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) throw invalid;
  const endpoint = { host: target.host, port: target.port, family };
  return target.tls ? tls.connect(endpoint) : net.createConnection(endpoint);
}

export function openRedirection({ kind, target, maxBufferedBytes, onReady, onData, onClose, onMediaMounted }) {
  const socket = dial(target);
  let credentials = { username: Buffer.from(target.username), password: target.password };
  let stage = 'start';
  let incoming = Buffer.alloc(0);
  let serialSequence = 1;
  let desktopStage = 0;
  let mediaSequence = 0;
  let mediaReplySequence = 0;
  let mediaRegistersRequested = false;
  const mediaRequests = [];
  let serialHeartbeat;
  let closed = false;
  // 避免后续事件的闭包保留设备的明文密码。
  const secure = target.tls;
  target = null;

  function close() {
    if (closed) return;
    closed = true;
    credentials = null;
    clearInterval(serialHeartbeat);
    socket.destroy();
  }

  function fail(reason, credentialsRejected = false) {
    if (closed) return;
    close();
    onClose(reason, credentialsRejected);
  }

  function write(data) {
    if (closed) return;
    if (socket.writableLength + data.length > maxBufferedBytes) {
      fail('timeout');
      return;
    }
    socket.write(data);
  }

  function serialPacket(command, length) {
    const packet = Buffer.alloc(length);
    packet[0] = command;
    packet.writeUInt32LE(serialSequence, 4);
    serialSequence = (serialSequence + 1) >>> 0;
    return packet;
  }

  function ready() {
    stage = 'ready';
    credentials = null;
    onReady();
  }

  function consumeHandshake() {
    if (stage === 'start') {
      if (incoming.length < 4) return 0;
      if (incoming[0] !== 0x11) throw invalid;
      if (incoming[1] !== 0) {
        const reason = { 1: 'disabled', 2: 'busy', 3: 'disabled' }[incoming[1]] ?? 'error';
        fail(reason);
        return 0;
      }
      if (incoming.length < 13 || incoming.length < 13 + incoming[12]) return 0;
      stage = 'methods';
      write(digestPacket(0));
      return 13 + incoming[12];
    }
    if (stage === 'kvm') {
      if (incoming.length < 8) return 0;
      if (incoming[0] !== 0x41) throw invalid;
      ready();
      return 8;
    }
    if (stage === 'sol') {
      if (incoming.length < 23) return 0;
      if (incoming[0] !== 0x21) throw invalid;
      // SOL 配置及接收标志沿用上游会话格式。
      const settings = serialPacket(0x27, 14);
      settings[10] = 0x1b;
      write(settings);
      if (closed) return 0;
      serialHeartbeat = setInterval(() => write(serialPacket(0x2b, 8)), 2000);
      serialHeartbeat.unref();
      ready();
      return 23;
    }
    if (incoming.length < 9) return 0;
    if (incoming[0] !== 0x14) throw invalid;
    const size = incoming.readUInt32LE(5);
    if (size > 768) throw invalid;
    if (incoming.length < 9 + size) return 0;
    const packet = incoming.subarray(0, 9 + size);
    const status = packet[1];
    const type = packet[4];
    if (stage === 'methods' && type === 0 && status === 0 && packet.subarray(9).includes(4)) {
      stage = 'challenge';
      const empty = Buffer.alloc(0);
      write(digestPacket(4, [credentials.username, empty, empty, redirectionPath, empty, empty, empty, empty]));
    } else if (stage === 'challenge' && type === 4 && status === 1) {
      const [realm, nonce, qop] = challengeFields(packet);
      const cnonce = randomBytes(16).toString('hex');
      const nc = '00000002';
      const ha1 = md5(credentials.username, ':', realm, ':', credentials.password);
      const response = md5(ha1, ':', nonce, `:${nc}:${cnonce}:auth:`, md5('POST:', redirectionPath));
      stage = 'digest';
      write(digestPacket(4, [credentials.username, realm, nonce, redirectionPath,
        Buffer.from(cnonce), Buffer.from(nc), Buffer.from(response), qop]));
      credentials = null;
    } else if (stage === 'digest' && type === 4 && status === 0) {
      if (kind === 'desktop') {
        stage = 'kvm';
        write(Buffer.from([0x40, 0, 0, 0, 0, 0, 0, 0]));
      } else if (kind === 'terminal') {
        stage = 'sol';
        const settings = serialPacket(0x20, 24);
        for (const [index, number] of [10000, 100, 0, 10000, 100, 0].entries()) {
          settings.writeUInt16LE(number, 8 + index * 2);
        }
        write(settings);
      } else {
        ready();
      }
    } else {
      fail('auth', stage === 'digest' && type === 4 && status === 1);
    }
    return 9 + size;
  }

  function consumeSerial() {
    if (incoming.length < 8) return 0;
    switch (incoming[0]) {
      case 0x29: return incoming.length >= 10 ? 10 : 0;
      case 0x2a: {
        if (incoming.length < 10) return 0;
        const length = 10 + incoming.readUInt16LE(8);
        if (incoming.length < length) return 0;
        if (length > 10) onData(incoming.subarray(10, length));
        return length;
      }
      case 0x2b: return 8;
      default: throw invalid;
    }
  }

  function consumeMedia() {
    const length = mediaReplyLength(incoming);
    if (!length || incoming.length < length) return 0;
    if (incoming.readUInt32LE(4) !== mediaReplySequence) throw invalid;
    mediaReplySequence = (mediaReplySequence + 1) >>> 0;
    if (incoming[0] === 0x49 && incoming[8] === 3 && mediaRequests.length) {
      const enabled = mediaRequests.shift();
      if (incoming.readUInt32LE(9) === 1) onMediaMounted?.(enabled);
    } else if (incoming[0] === 0x49 && incoming[8] === 2 && mediaRegistersRequested) {
      onMediaMounted?.((incoming.readUInt32LE(9) & 2) !== 0);
    } else if (incoming[0] === 0x43) {
      mediaRequests.length = 0;
      onMediaMounted?.(false);
    }
    onData(incoming.subarray(0, length));
    return length;
  }

  function forward(data) {
    if (stage !== 'ready' || closed || !data.length) return false;
    if (kind === 'terminal') {
      for (let offset = 0; offset < data.length && !closed; offset += 4096) {
        const payload = data.subarray(offset, offset + 4096);
        const header = serialPacket(0x28, 10);
        header.writeUInt16LE(payload.length, 8);
        write(Buffer.concat([header, payload]));
      }
      return !closed;
    }
    try {
      let offset = 0;
      while (offset < data.length) {
        const frame = data.subarray(offset);
        let length;
        if (kind === 'desktop') {
          if (desktopStage === 0 && frame.subarray(0, rfbVersion.length).equals(rfbVersion)) {
            length = rfbVersion.length;
            desktopStage++;
          } else if ((desktopStage === 1 && frame[0] === 1) ||
              (desktopStage === 2 && (frame[0] === 0 || frame[0] === 1))) {
            length = 1;
            desktopStage++;
          } else if (desktopStage === 3) {
            length = desktopFrameLength(frame);
          } else {
            throw invalid;
          }
        } else {
          if (frame.length < 8 || frame[1] !== 0 || frame[2] !== 0 ||
              frame.readUInt32LE(4) !== mediaSequence || (frame[0] === 0x40) !== (mediaSequence === 0)) {
            throw invalid;
          }
          length = mediaFrameLength(frame);
          // 仅 AMT 确认当前会话启用 IDE-R 后才计为挂载。
          if (frame[0] === 0x48 && frame[8] === 3) {
            if (frame.length < length || mediaRequests.length >= 8) throw invalid;
            mediaRegistersRequested = true;
            mediaRequests.push((frame.readUInt32LE(9) & 1) !== 0);
          }
          mediaSequence = (mediaSequence + 1) >>> 0;
        }
        if (frame.length < length) throw invalid;
        offset += length;
      }
    } catch {
      return false;
    }
    write(data);
    return !closed;
  }

  socket.setNoDelay(true);
  socket.once(secure ? 'secureConnect' : 'connect', () => write(startPackets[kind]));
  socket.on('error', () => fail('unreachable'));
  socket.once('close', () => fail('unreachable'));
  socket.on('data', (data) => {
    incoming = incoming.length ? Buffer.concat([incoming, data]) : data;
    try {
      while (!closed && incoming.length) {
        if (stage === 'ready' && kind === 'desktop') {
          onData(incoming);
          incoming = Buffer.alloc(0);
          return;
        }
        const length = stage !== 'ready' ? consumeHandshake() : kind === 'terminal' ? consumeSerial() : consumeMedia();
        if (!length) return;
        incoming = incoming.subarray(length);
      }
    } catch {
      fail('error');
    }
  });

  return { forward, close, get bufferedAmount() { return socket.writableLength; } };
}
