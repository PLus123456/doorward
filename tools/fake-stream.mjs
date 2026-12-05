import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createFakeDesktop } from './fake-stream-desktop.mjs';
import { createFakeMedia } from './fake-stream-media.mjs';

const realm = 'Fake AMT Redirection';
const authUri = '/RedirectionService';
const qop = 'auth';
const maxPendingBytes = 1024 * 1024;
const protocols = new Map([
  ['SOL ', createFakeTerminal],
  ['KVMR', createFakeDesktop],
  ['IDER', createFakeMedia],
]);

export async function startFakeRedirection({ username, password, socketPath, port = 0 }) {
  if (typeof username !== 'string' || !username || Buffer.byteLength(username) > 255 ||
      typeof password !== 'string' || !password) {
    throw new TypeError('假 AMT 重定向需要显式提供本地测试凭据');
  }
  if (socketPath !== undefined && (typeof socketPath !== 'string' || !socketPath || socketPath.includes('\0'))) {
    throw new TypeError('无效的假 AMT Unix socket 路径');
  }

  const credentials = { username, ha1: md5(`${username}:${realm}:${password}`) };
  const connections = new Set();
  const server = createServer(socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    serveConnection(socket, credentials);
  });
  server.listen(socketPath === undefined ? { host: '127.0.0.1', port } : { path: socketPath });
  await once(server, 'listening');

  let closing;
  const address = server.address();
  return {
    socketPath: typeof address === 'string' ? address : null,
    port: typeof address === 'string' ? null : address.port,
    close() {
      closing ??= new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        for (const socket of connections) socket.destroy();
      });
      return closing;
    },
  };
}

function serveConnection(socket, credentials) {
  let pending = Buffer.alloc(0);
  let receive = startSession;
  let openProtocol;
  let nonce;
  let ended = false;

  function finish(packet) {
    ended = true;
    socket.end(packet);
  }

  function startSession(data) {
    if (data.length < 8) return 0;
    openProtocol = protocols.get(data.toString('ascii', 4, 8));
    if (data[0] !== 0x10 || !openProtocol) {
      finish(Buffer.from([0x11, 1, 0, 0]));
      return 8;
    }
    const response = Buffer.alloc(13);
    response[0] = 0x11;
    socket.write(response);
    receive = authenticate;
    return 8;
  }

  function authenticate(data) {
    if (data[0] !== 0x13) throw new Error('无效的假 AMT 认证指令');
    if (data.length < 9) return 0;
    const type = data[4];
    const payloadLength = data.readUInt32LE(5);
    if (payloadLength > 2048) throw new Error('假 AMT 认证包过长');
    const length = 9 + payloadLength;
    if (data.length < length) return 0;

    if (type === 0 && payloadLength === 0 && !nonce) {
      socket.write(authReply(0, 0, Buffer.from([4])));
      return length;
    }
    if (type !== 4) {
      finish(authReply(2, type));
      return length;
    }

    const fields = readDigestFields(data.subarray(9, length));
    if (!nonce) {
      if (!fields || fields[3] !== authUri || !fields[0]) {
        finish(authReply(1, 4));
        return length;
      }
      nonce = randomBytes(16).toString('hex');
      socket.write(authReply(1, 4, digestFields(realm, nonce, qop)));
      return length;
    }

    if (!validResponse(fields, nonce, credentials)) {
      finish(authReply(1, 4));
      return length;
    }
    socket.write(authReply(0, 4));
    receive = openProtocol(socket);
    return length;
  }

  socket.on('error', () => socket.destroy());
  socket.on('data', chunk => {
    if (ended) return;
    if (pending.length + chunk.length > maxPendingBytes) {
      socket.destroy();
      return;
    }
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    try {
      while (!ended && !socket.destroyed && pending.length) {
        const length = receive(pending);
        if (length === 0) break;
        pending = pending.subarray(length);
      }
    } catch {
      socket.destroy();
    }
  });
}

function authReply(status, type, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(9);
  header[0] = 0x14;
  header[1] = status;
  header[4] = type;
  header.writeUInt32LE(payload.length, 5);
  return Buffer.concat([header, payload]);
}

function digestFields(...values) {
  return Buffer.concat(values.flatMap(value => {
    const bytes = Buffer.from(value);
    return [Buffer.from([bytes.length]), bytes];
  }));
}

function readDigestFields(payload) {
  const fields = [];
  let index = 0;
  while (index < payload.length && fields.length < 8) {
    const size = payload[index++];
    if (index + size > payload.length) return null;
    fields.push(payload.toString('utf8', index, index + size));
    index += size;
  }
  return fields.length === 8 && index === payload.length ? fields : null;
}

function validResponse(fields, nonce, credentials) {
  if (!fields) return false;
  const [user, replyRealm, replyNonce, uri, cnonce, nc, response, replyQop] = fields;
  if (user !== credentials.username || replyRealm !== realm || replyNonce !== nonce || uri !== authUri ||
      replyQop !== qop || !cnonce || !/^[0-9a-f]{1,8}$/i.test(nc) || Number.parseInt(nc, 16) === 0 ||
      !/^[0-9a-f]{32}$/i.test(response)) {
    return false;
  }
  const expected = md5(`${credentials.ha1}:${nonce}:${nc}:${cnonce}:${qop}:${md5(`POST:${authUri}`)}`);
  return timingSafeEqual(Buffer.from(response, 'hex'), Buffer.from(expected, 'hex'));
}

function md5(value) {
  return createHash('md5').update(value).digest('hex');
}

function createFakeTerminal(socket) {
  let configured = false;
  let started = false;
  let sequence = 1;

  function packet(command, length) {
    const reply = Buffer.alloc(length);
    reply[0] = command;
    reply.writeUInt32LE(sequence++, 4);
    return reply;
  }

  function echo(payload) {
    const header = packet(0x2a, 10);
    header.writeUInt16LE(payload.length, 8);
    socket.write(Buffer.concat([header, payload]));
  }

  return function receive(data) {
    switch (data[0]) {
      case 0x12:
        if (data.length < 4) return 0;
        socket.destroy();
        return 4;
      case 0x20:
        if (data.length < 24) return 0;
        configured = true;
        socket.write(packet(0x21, 23));
        return 24;
      case 0x27:
        if (data.length < 14) return 0;
        if (!configured) throw new Error('假 AMT 串口尚未配置');
        started = true;
        echo(Buffer.from('\r\nFake AMT serial console\r\n> '));
        return 14;
      case 0x28: {
        if (data.length < 10) return 0;
        const length = 10 + data.readUInt16LE(8);
        if (data.length < length) return 0;
        if (!started) throw new Error('假 AMT 串口尚未打开');
        echo(data.subarray(10, length));
        return length;
      }
      case 0x2b:
        if (data.length < 8) return 0;
        socket.write(packet(0x2b, 8));
        return 8;
      default:
        throw new Error('无效的假 AMT 串口指令');
    }
  };
}
