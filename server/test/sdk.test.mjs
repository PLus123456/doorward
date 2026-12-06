import assert from 'node:assert/strict';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { deflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import sdk, { amtSdk } from '../../sdk/index.js';

const encode = text => Buffer.from(text);

function browser(t, { ticketStatus = 200, sessionStatuses = [200] } = {}) {
  const requests = [];
  const sockets = [];
  let sessionIndex = 0;
  const values = {
    location: new URL('https://amt.example.invalid/sdk/demo/'),
    async fetch(path, options) {
      requests.push([path, options]);
      if (path === '/api/session') {
        const status = sessionStatuses[sessionIndex++] ?? 200;
        return Response.json({ csrfToken: 'fixture-csrf', user: { role: 'operator' } }, { status });
      }
      assert.equal(path, '/api/stream-tickets');
      return ticketStatus === 200
        ? Response.json({ ticket: 'opaque-fixture-ticket' })
        : Response.json({ error: 'busy', message: '这项功能正在使用中。' }, { status: ticketStatus });
    },
    WebSocket: class {
      readyState = 1;
      bufferedAmount = 0;
      sent = [];
      constructor(url) { this.url = url; sockets.push(this); }
      send(payload) { this.sent.push(typeof payload === 'string' ? payload : Buffer.from(payload)); }
      close(code) { this.readyState = 3; this.closeCode = code; }
      serverSend(value) {
        const data = typeof value === 'string' ? value : Uint8Array.from(value).buffer;
        this.onmessage?.({ data });
      }
      serverClose(code, reason) {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    },
  };
  for (const [name, value] of Object.entries(values)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  return {
    requests,
    sockets,
    async socket() {
      await setImmediate();
      assert.equal(sockets.length, 1);
      return sockets[0];
    },
  };
}

class Element extends EventTarget {
  constructor() {
    super();
    this.ownerDocument = { createElement: () => new Element() };
  }
  style = {};
  children = [];
  scrollHeight = 0;
  scrollTop = 0;
  clientHeight = 0;
  textContent = '';
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0]; }
  get allText() { return this.textContent + this.children.map(child => child.allText).join(''); }
  setAttribute() {}
  append(...items) {
    for (const child of items) {
      child.parent = this;
      this.children.push(child);
    }
  }
  remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  focus() { this.focused = true; }
  event(name, properties) {
    const event = Object.assign(new Event(name, { cancelable: true }), properties);
    this.dispatchEvent(event);
    return event;
  }
}

class Canvas extends Element {
  images = [];
  context = {
    clearRect: () => { this.images.length = 0; },
    createImageData(width, height) { return { data: new Uint8ClampedArray(width * height * 4), width, height }; },
    putImageData: (image, x, y) => { this.images.push({ image, x, y }); },
  };
  getContext() { return this.context; }
  getBoundingClientRect() { return { left: 20, top: 20, width: 100, height: 100 }; }
  toBlob(callback, type) { callback(new Blob(['image fixture'], { type })); }
}

function startRfb(socket, width = 2, height = 1) {
  socket.serverSend('{"state":"ready"}');
  socket.serverSend(encode('RFB 004'));
  socket.serverSend(encode('.000\n'));
  assert.equal(socket.sent.at(-1).toString(), 'RFB 003.008\n');
  socket.serverSend([2, 16]);
  assert.equal(socket.sent.length, 1 + socket.sent.filter(value => typeof value === 'string').length);
  socket.serverSend([1]);
  assert.deepEqual(socket.sent.at(-1), Buffer.of(1));
  socket.serverSend([0, 0, 0, 0]);
  assert.deepEqual(socket.sent.at(-1), Buffer.of(1));
  const init = Buffer.alloc(24);
  init.writeUInt16BE(width, 0);
  init.writeUInt16BE(height, 2);
  socket.serverSend(init);
}

function rectangle({ encoding = 0, width = 2, height = 1, data }) {
  const header = Buffer.alloc(encoding === 16 ? 20 : 16);
  header[3] = 1;
  header.writeUInt16BE(width, 8);
  header.writeUInt16BE(height, 10);
  header.writeInt32BE(encoding, 12);
  if (encoding === 16) header.writeUInt32BE(data.length, 16);
  return Buffer.concat([header, data]);
}

function stored(data) {
  const header = Buffer.alloc(5);
  header.writeUInt16LE(data.length, 1);
  header.writeUInt16LE(data.length ^ 65535, 3);
  return Buffer.concat([header, data]);
}

function statsNow(link) {
  let stats;
  link.onStats(current => { stats = current; })();
  return stats;
}

test('desktop uses a same-origin ticket, handles consent, and paints fragmented RGB565 RLE', async t => {
  const mock = browser(t);
  const canvas = new Canvas();
  assert.equal(sdk, amtSdk);
  const desktop = sdk.openDesktop({ deviceId: 'desktop-demo', canvas });
  t.after(desktop.close);
  const states = [];
  desktop.onState((state, info) => states.push([state, info?.reason]));
  assert.equal(desktop.quality, 'color64k');
  const socket = await mock.socket();
  assert.equal(socket.url.href, 'wss://amt.example.invalid/api/stream?ticket=opaque-fixture-ticket');
  assert.equal(mock.requests[1][1].credentials, 'same-origin');
  assert.equal(mock.requests[1][1].headers['X-CSRF-Token'], 'fixture-csrf');
  assert.deepEqual(JSON.parse(mock.requests[1][1].body), { deviceId: 'desktop-demo', kind: 'desktop' });
  socket.serverSend('{"state":"consent"}');
  desktop.submitConsentCode('12345');
  assert.equal(socket.sent.length, 0);
  desktop.submitConsentCode('012345');
  assert.deepEqual(JSON.parse(socket.sent.at(-1)), { consentCode: '012345' });
  socket.serverSend('{"state":"consent","message":"请重试。"}');
  startRfb(socket);
  assert.deepEqual(states.map(([state]) => state), ['connecting', 'consent', 'consent', 'connecting', 'connected']);
  const format = socket.sent.find(value => Buffer.isBuffer(value) && value.length === 20);
  assert.equal(format[4], 16);
  assert.equal(format.readUInt16BE(10), 63);
  assert.deepEqual([...socket.sent.at(-1)], [3, 0, 0, 0, 0, 0, 0, 2, 0, 1]);

  const frame = rectangle({ encoding: 16, data: stored(Buffer.of(1, 0, 0xf8)) });
  socket.serverSend(frame.subarray(0, 17));
  assert.equal(canvas.images.length, 0);
  socket.serverSend(frame.subarray(17));
  assert.deepEqual([...canvas.images[0].image.data], [255, 0, 0, 255, 255, 0, 0, 255]);
  assert.equal((await desktop.screenshot()).type, 'image/png');
  const { width, height, bytesIn, bytesOut } = statsNow(desktop);
  assert.equal(width, 2);
  assert.equal(height, 1);
  assert.ok(bytesIn > frame.length && bytesOut > 20);
  socket.serverClose(4423, '连接已被断开。');
  assert.deepEqual(states.at(-1), ['closed', 'kicked']);
  desktop.close();
  assert.equal(states.filter(([state]) => state === 'closed').length, 1);
});

test('desktop switches pixel format between updates and decodes deflated and raw tiles', async t => {
  const mock = browser(t);
  const canvas = new Canvas();
  const desktop = sdk.openDesktop({ deviceId: 'desktop-demo', canvas });
  t.after(desktop.close);
  const socket = await mock.socket();
  startRfb(socket);
  const compressed = deflateRawSync(Buffer.of(2, 0x1f, 0x00, 0xe0, 0x07, 0x40));
  socket.serverSend(rectangle({ encoding: 16, data: compressed }));
  assert.equal(desktop.state, 'connected');
  assert.deepEqual([...canvas.images[0].image.data], [0, 0, 255, 255, 0, 255, 0, 255]);
  desktop.setQuality('color256');
  assert.equal(socket.sent.at(-2)[4], 8);
  assert.equal(desktop.quality, 'color256');
  desktop.setQuality('gray');
  assert.equal(desktop.quality, 'color256');
  socket.serverSend(rectangle({ data: Buffer.of(0xe0, 0x03) }));
  assert.deepEqual([...canvas.images[1].image.data], [255, 0, 0, 255, 0, 0, 255, 255]);
  await setTimeout(60);
  assert.equal(socket.sent.at(-2)[4], 16);
  assert.equal(desktop.quality, 'gray');
  socket.serverSend(rectangle({ data: Buffer.of(0xe0, 0x07, 0xff, 0xff) }));
  assert.deepEqual([...canvas.images[2].image.data], [149, 149, 149, 255, 255, 255, 255, 255]);
  socket.serverSend(rectangle({ encoding: -223, width: 4, height: 3, data: Buffer.alloc(0) }));
  assert.equal(statsNow(desktop).width, 4);
  assert.equal(statsNow(desktop).height, 3);
});

test('desktop input stays on its canvas, releases held input, and obeys view-only', async t => {
  const mock = browser(t);
  const canvas = new Canvas();
  const desktop = sdk.openDesktop({ deviceId: 'desktop-demo', canvas });
  t.after(desktop.close);
  const socket = await mock.socket();
  startRfb(socket, 100, 50);
  let sent = socket.sent.length;
  const outside = new Element();
  outside.event('keydown', { key: 'a', code: 'KeyA' });
  assert.equal(socket.sent.length, sent);
  const event = canvas.event('keydown', { key: 'a', code: 'KeyA' });
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(socket.sent.at(-1), Buffer.of(4, 1, 0, 0, 0, 0, 0, 97));
  canvas.event('pointerdown', { clientX: 70, clientY: 70, buttons: 2 });
  assert.equal(canvas.focused, true);
  assert.deepEqual(socket.sent.at(-1), Buffer.of(5, 4, 0, 50, 0, 25));
  desktop.setViewOnly(true);
  assert.deepEqual(socket.sent.at(-2), Buffer.of(4, 0, 0, 0, 0, 0, 0, 97));
  assert.deepEqual(socket.sent.at(-1), Buffer.of(5, 0, 0, 50, 0, 25));
  sent = socket.sent.length;
  assert.equal(canvas.event('keydown', { key: 'a', code: 'KeyA' }).defaultPrevented, false);
  desktop.sendCtrlAltDel();
  desktop.sendKeys('alt+tab');
  desktop.typeText('X');
  assert.equal(socket.sent.length, sent);
  desktop.setViewOnly(false);
  desktop.sendCtrlAltDel();
  assert.equal(socket.sent.at(-1).length, 48);
  assert.equal(socket.sent.at(-1).readUInt32BE(20), 0xffff);
  desktop.sendKeys('ctrl+alt+f7');
  assert.equal(socket.sent.at(-1).readUInt32BE(20), 0xffc4);
  desktop.typeText('Z');
  await setTimeout(40);
  assert.equal(socket.sent.at(-1).readUInt32BE(4), 90);
  desktop.close();
  assert.equal(socket.closeCode, 1000);
  assert.equal(canvas.event('keydown', { key: 'a', code: 'KeyA' }).defaultPrevented, false);
});

test('serial terminal renders split ANSI sequences and confines keyboard events to its view', async t => {
  const mock = browser(t);
  const container = new Element();
  const terminal = sdk.openTerminal({ deviceId: 'serial-demo', container });
  t.after(terminal.close);
  const socket = await mock.socket();
  socket.serverSend('{"state":"ready"}');
  const view = container.firstElementChild;
  terminal.focus();
  assert.equal(view.focused, true);
  socket.serverSend(encode('\x1b[2J\x1b[3'));
  socket.serverSend(encode('1mAMT\x1b[0m <b>'));
  assert.match(container.allText, /AMT <b>/);
  assert.equal(view.children[1].firstElementChild.firstElementChild.style.color, '#b00');
  socket.serverSend(encode('串').subarray(0, 1));
  socket.serverSend(encode('串').subarray(1));
  assert.match(container.allText, /AMT <b>串/);
  socket.serverSend(Buffer.of(0xc4, 0xb3, 0x0d));
  terminal.sendKeys('ctrl+c');
  terminal.sendKeys('f10');
  terminal.typeText('ok');
  assert.deepEqual(socket.sent.map(value => value.toString()), ['\x03', '\x1b[OM', 'ok']);
  container.event('keydown', { key: 'e' });
  assert.equal(socket.sent.length, 3);
  view.event('keydown', { key: 'x' });
  assert.equal(socket.sent.at(-1).toString(), 'x');
  terminal.close();
  assert.equal(socket.closeCode, 1000);
  assert.equal(container.childElementCount, 0);
  assert.equal(view.event('keydown', { key: 'a' }).defaultPrevented, false);
});

function startIder(socket) {
  socket.serverSend('{"state":"ready"}');
  assert.equal(socket.sent[0].length, 18);
  assert.equal(socket.sent[0][0], 0x40);
  const open = Buffer.alloc(30);
  open[0] = 0x41;
  open.writeUInt16LE(8192, 16);
  open.writeUInt16LE(8192, 18);
  const status = Buffer.alloc(13);
  status[0] = 0x49;
  status.writeUInt32LE(1, 4);
  status[8] = 3;
  status.writeUInt32LE(1, 9);
  socket.serverSend(Buffer.concat([open, status.subarray(0, 8)]));
  assert.equal(socket.sent[1][0], 0x48);
  socket.serverSend(status.subarray(8));
}

function mediaPacket({ seq, lba, count, cdrom, command = 0x28 }) {
  const read = Buffer.alloc(28);
  read[0] = 0x50;
  read.writeUInt32LE(seq, 4);
  read[14] = cdrom ? 0x10 : 0x00;
  read[16] = command;
  read.writeUInt32BE(lba, 18);
  read.writeUInt16BE(count, 23);
  return read;
}

test('IDE-R reads only the requested disk sectors, including offsets above 2 GiB', async t => {
  const mock = browser(t);
  const slices = [];
  const disk = (id, size) => ({
    size,
    slice(start, end) { slices.push([id, start, end]); return new Blob([Buffer.alloc(end - start, id)]); },
  });
  const media = sdk.mountMedia({ deviceId: 'media-demo', cdrom: disk(1, 4294975488), floppy: disk(2, 4096) });
  t.after(media.close);
  const socket = await mock.socket();
  startIder(socket);
  assert.equal(media.state, 'connected');
  assert.deepEqual(slices, []);
  socket.serverSend(mediaPacket({ seq: 2, lba: 0x200000, count: 1, cdrom: true }));
  socket.serverSend(mediaPacket({ seq: 3, lba: 4, count: 1, cdrom: false }));
  await setImmediate();
  const sectors = socket.sent.filter(frame => frame[0] === 0x54);
  assert.deepEqual(slices, [[1, 4294967296, 4294969344], [2, 2048, 2560]]);
  assert.deepEqual(sectors.map(frame => frame.readUInt16LE(9)), [2048, 512]);
  assert.deepEqual(sectors.map(frame => frame.length), [2082, 546]);
  assert.deepEqual(sectors.map(frame => frame[34]), [1, 2]);
  assert.equal(statsNow(media).reads, 2);
  socket.serverSend(mediaPacket({ seq: 4, lba: 0, count: 1, cdrom: false, command: 0x2a }));
  assert.equal(socket.sent.at(-1)[0], 0x51);
  assert.equal(slices.length, 2);
});

test('ticket rejection and closing early do not leave a socket or a live subscription', async t => {
  const mock = browser(t, { ticketStatus: 409 });
  const first = sdk.openDesktop({ deviceId: 'busy-demo', canvas: new Canvas() });
  t.after(first.close);
  const states = [];
  first.onState((state, info) => states.push([state, info?.reason]));
  await setImmediate();
  assert.deepEqual(states, [['connecting', undefined], ['closed', 'busy']]);
  assert.equal(mock.sockets.length, 0);
  const second = sdk.openDesktop({ deviceId: 'cancelled-demo', canvas: new Canvas() });
  second.close();
  await setImmediate();
  assert.equal(second.state, 'closed');
  assert.equal(mock.sockets.length, 0);
  assert.equal(mock.requests.length, 2);
});

test('SDK reports busy when a competing stream claims capacity during upgrade', async t => {
  const mock = browser(t);
  const desktop = sdk.openDesktop({ deviceId: 'busy-race', canvas: new Canvas() });
  t.after(desktop.close);
  const socket = await mock.socket();
  socket.serverClose(4409, '这项功能正在使用中。');
  let result;
  desktop.onState((state, info) => {
    result = [state, info?.reason];
  })();
  assert.deepEqual(result, ['closed', 'busy']);
  assert.equal(mock.requests.length, 2);
});

test('SDK classifies a session expiring during upgrade without requesting another ticket', async t => {
  const mock = browser(t, { sessionStatuses: [200, 401] });
  const terminal = sdk.openTerminal({ deviceId: 'expired-race', container: new Element() });
  t.after(terminal.close);
  const states = [];
  terminal.onState((state, info) => states.push([state, info?.reason]));
  const socket = await mock.socket();
  socket.serverClose(1006);
  await setImmediate();
  assert.deepEqual(states.at(-1), ['closed', 'denied']);
  assert.deepEqual(mock.requests.map(([path]) => path), ['/api/session', '/api/stream-tickets', '/api/session']);
});
