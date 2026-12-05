import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { startFakeRedirection } from '../../tools/fake-stream.mjs';

const timeout = 5_000;
const uri = '/RedirectionService';

async function fixture(t, loopback = false) {
  const credentials = {
    username: `sim-${randomBytes(5).toString('hex')}`,
    password: randomBytes(24).toString('hex'),
  };
  const directory = await mkdtemp(join(tmpdir(), 'amt-stream-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fake = await startFakeRedirection({
    ...credentials,
    ...(loopback ? { port: 0 } : { socketPath: join(directory, 'redir.sock') }),
  });
  t.after(() => fake.close());
  const socket = createConnection(fake.socketPath ? { path: fake.socketPath } : { host: '127.0.0.1', port: fake.port });
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  const source = socket[Symbol.asyncIterator]();
  let received = Buffer.alloc(0);

  async function read(length) {
    while (received.length < length) {
      const chunk = await source.next();
      assert.equal(chunk.done, false, '假 AMT 提前断开');
      received = Buffer.concat([received, chunk.value]);
    }
    const result = received.subarray(0, length);
    received = received.subarray(length);
    return result;
  }

  return { ...credentials, socket, source, read };
}

function packStrings(values) {
  const parts = values.map(value => {
    const bytes = Buffer.from(value);
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  });
  return Buffer.concat(parts);
}

function unpackStrings(packet) {
  const values = [];
  let offset = 0;
  while (offset < packet.length) {
    const length = packet[offset++];
    values.push(packet.toString('utf8', offset, offset + length));
    offset += length;
  }
  return values;
}

function authentication(type, fields = []) {
  const data = packStrings(fields);
  const header = Buffer.alloc(9);
  header[0] = 0x13;
  header[4] = type;
  header.writeUInt32LE(data.length, 5);
  return Buffer.concat([header, data]);
}

async function readChallenge(read, status, type) {
  const reply = await read(9);
  assert.deepEqual([...reply.subarray(0, 5)], [0x14, status, 0, 0, type]);
  return read(reply.readUInt32LE(5));
}

async function digestLogin(client, protocol, goodProof = true) {
  const { username, password, read, socket } = client;
  const signature = Buffer.from(protocol);
  socket.write(Buffer.from([0x10, Number(protocol === 'KVMR'), 0, 0]));
  await setTimeout(2);
  socket.write(signature);
  const start = await read(13);
  assert.equal(start[0], 0x11);
  assert.equal(start[1], 0);

  socket.write(authentication(0));
  assert.deepEqual(await readChallenge(read, 0, 0), Buffer.from([4]));

  socket.write(authentication(4, [username, '', '', uri, '', '', '', '']));
  const [realm, nonce, qop] = unpackStrings(await readChallenge(read, 1, 4));
  assert.equal(qop, 'auth');
  assert.ok(realm);
  assert.match(nonce, /^[0-9a-f]{32}$/);
  const cnonce = randomBytes(16).toString('hex');
  const nc = '00000001';
  const hash = value => createHash('md5').update(value).digest('hex');
  const secret = goodProof ? password : randomBytes(24).toString('hex');
  const proof = hash([hash(`${username}:${realm}:${secret}`), nonce, nc, cnonce, qop, hash(`POST:${uri}`)].join(':'));
  socket.write(authentication(4, [username, realm, nonce, uri, cnonce, nc, proof, qop]));
  assert.equal((await readChallenge(read, goodProof ? 0 : 1, 4)).length, 0);
}

function command(code, size, sequence = 0) {
  const buffer = Buffer.alloc(size);
  buffer[0] = code;
  if (size >= 8) buffer.writeUInt32LE(sequence, 4);
  return buffer;
}

test('假 AMT 拒绝不匹配的 Digest 响应', { timeout }, async t => {
  const client = await fixture(t);
  await digestLogin(client, 'SOL ', false);
  assert.equal((await client.source.next()).done, true);
});

test('假 AMT 串口发送横幅并回显分片的原始字节', { timeout }, async t => {
  const client = await fixture(t);
  const { read, socket } = client;
  await digestLogin(client, 'SOL ');
  socket.write(Buffer.concat([command(0x20, 24, 1), command(0x27, 14, 2)]));
  assert.equal((await read(23))[0], 0x21);

  const banner = await read(10);
  assert.equal(banner[0], 0x2a);
  assert.match((await read(banner.readUInt16LE(8))).toString(), /Fake AMT serial console/);

  const data = Buffer.from([0x41, 0x0d, 0x1b, 0x80, 0xff]);
  const header = command(0x28, 10, 3);
  header.writeUInt16LE(data.length, 8);
  socket.write(Buffer.concat([header, data.subarray(0, 2)]));
  await setTimeout(2);
  socket.write(Buffer.concat([data.subarray(2), command(0x2b, 8, 4)]));
  const reply = await read(10);
  assert.equal(reply[0], 0x2a);
  assert.deepEqual(await read(reply.readUInt16LE(8)), data);
  assert.equal((await read(8))[0], 0x2b);
});

async function readFrame(read, encoding, bytesPerPixel) {
  const header = await read(4);
  assert.equal(header[0], 0);
  assert.equal(header.readUInt16BE(2), 60);
  const pixels = [];

  for (let i = 0; i < 60; i++) {
    const tile = await read(12);
    assert.equal(tile.readInt32BE(8), encoding);
    assert.equal(tile.readUInt16BE(4), 64);
    assert.equal(tile.readUInt16BE(6), 64);
    if (encoding === 16) {
      const block = await read((await read(4)).readUInt32BE());
      assert.equal(block.length, 6 + bytesPerPixel);
      assert.equal(block.readUInt16LE(1), 1 + bytesPerPixel);
      assert.equal(block[5], 1);
      pixels.push(block.subarray(6));
    } else {
      const block = await read(64 * 64 * bytesPerPixel);
      assert.deepEqual(block.subarray(0, bytesPerPixel), block.subarray(-bytesPerPixel));
      pixels.push(block.subarray(0, bytesPerPixel));
    }
  }
  return Buffer.concat(pixels);
}

test('假 AMT 桌面在回环上协商 RFB 并更新 RLE 和原始画面', { timeout }, async t => {
  const client = await fixture(t, true);
  const { read, socket } = client;
  assert.equal(socket.remoteAddress, '127.0.0.1');
  await digestLogin(client, 'KVMR');
  socket.write(command(0x40, 8));
  assert.equal((await read(8))[0], 0x41);
  assert.equal((await read(12)).toString(), 'RFB 004.000\n');
  socket.write('RFB 003.008\n');
  assert.deepEqual(await read(2), Buffer.from([1, 1]));
  socket.write(Buffer.from([1]));
  assert.equal((await read(4)).readUInt32BE(), 0);
  socket.write(Buffer.from([1]));
  const serverInit = await read(24);
  assert.equal(serverInit.readUInt16BE(0), 640);
  assert.equal(serverInit.readUInt16BE(2), 384);
  assert.equal(serverInit[4], 16);
  assert.equal((await read(serverInit.readUInt32BE(20))).toString(), 'Fake AMT desktop');

  const encodings = Buffer.from([2, 0, 0, 2, 0, 0, 0, 16, 0, 0, 0, 0]);
  const frame = Buffer.from([3, 0, 0, 0, 0, 0, 0x02, 0x80, 0x01, 0x80]);
  socket.write(Buffer.concat([encodings, frame]));
  const first = await readFrame(read, 16, 2);
  socket.write(frame);
  assert.notDeepEqual(await readFrame(read, 16, 2), first);

  const gray = Buffer.from([0, 0, 0, 0, 8, 8, 0, 1, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const raw = Buffer.from([2, 0, 0, 1, 0, 0, 0, 0]);
  socket.write(Buffer.concat([gray, raw, frame]));
  await readFrame(read, 0, 1);
});

test('假 AMT 镜像握手后依次请求光盘和软盘的首扇区', { timeout }, async t => {
  const client = await fixture(t);
  const { read, socket } = client;
  await digestLogin(client, 'IDER');
  socket.write(command(0x40, 18));
  const open = await read(30);
  assert.equal(open[0], 0x41);
  assert.equal(open.readUInt32LE(4), 0);
  assert.equal(open.readUInt16LE(16), 8192);

  const enable = command(0x48, 13, 1);
  enable[8] = 3;
  enable.writeUInt32LE(0x19, 9);
  socket.write(enable);
  const status = await read(13);
  assert.equal(status[0], 0x49);
  assert.equal(status[8], 3);
  assert.equal(status.readUInt32LE(9), 1);

  const cdrom = await read(28);
  assert.equal(cdrom[0], 0x50);
  assert.equal(cdrom[14], 0xb0);
  assert.equal(cdrom[16], 0x28);
  assert.equal(cdrom.readUInt32BE(18), 0);
  assert.equal(cdrom.readUInt16BE(23), 1);
  const cdromData = command(0x54, 34, 2);
  cdromData[3] = 2;
  cdromData.writeUInt16LE(2048, 9);
  socket.write(Buffer.concat([cdromData, Buffer.alloc(2048, 0x76)]));

  const floppy = await read(28);
  assert.equal(floppy[0], 0x50);
  assert.equal(floppy[14], 0xa0);
  assert.equal(floppy[16], 0x28);
  assert.equal(floppy.readUInt16BE(23), 1);

  socket.write(Buffer.concat([command(0x51, 31, 3), command(0x44, 8, 4)]));
  assert.equal((await read(8))[0], 0x45);
});
