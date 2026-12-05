const version = 'RFB 004.000\n';
const tileSize = 64;
const columns = 10;
const rows = 6;
const width = columns * tileSize;
const height = rows * tileSize;
const serverName = Buffer.from('Fake AMT desktop');
const rgb565 = { bits: 16, max: [31, 63, 31], shift: [11, 5, 0] };
const bars = [
  [220, 72, 103], [224, 127, 74], [236, 193, 102], [151, 200, 107], [83, 177, 141],
  [75, 168, 202], [97, 141, 224], [126, 102, 213], [184, 110, 210], [219, 124, 174],
];
const background = [[28, 37, 53], [39, 50, 68]];
const marker = [250, 234, 195];
const pointerColor = [121, 216, 214];

export function createFakeDesktop(socket) {
  let receive = open;
  let format = rgb565;
  let rle = false;
  let frame = 0;
  let pointerTile = -1;
  let updateTimer;
  let lastUpdate = 0;

  socket.once('close', () => clearTimeout(updateTimer));

  function open(data) {
    if (data[0] !== 0x40) throw new Error('无效的假 AMT 桌面启动指令');
    if (data.length < 8) return 0;
    socket.write(Buffer.concat([Buffer.from([0x41, 0, 0, 0, 0, 0, 0, 0]), Buffer.from(version)]));
    receive = receiveVersion;
    return 8;
  }

  function receiveVersion(data) {
    if (data.length < 12) return 0;
    const clientVersion = data.toString('ascii', 0, 12);
    if (clientVersion !== version && clientVersion !== 'RFB 003.008\n') throw new Error('无效的 RFB 版本');
    socket.write(Buffer.from([1, 1]));
    receive = receiveSecurity;
    return 12;
  }

  function receiveSecurity(data) {
    if (data[0] !== 1) throw new Error('无效的 RFB 认证类型');
    socket.write(Buffer.alloc(4));
    receive = initialize;
    return 1;
  }

  function initialize() {
    const header = Buffer.alloc(24);
    header.writeUInt16BE(width, 0);
    header.writeUInt16BE(height, 2);
    header.set([16, 16, 0, 1], 4);
    for (const [channel, max] of rgb565.max.entries()) header.writeUInt16BE(max, 8 + channel * 2);
    header.set(rgb565.shift, 14);
    header.writeUInt32BE(serverName.length, 20);
    socket.write(Buffer.concat([header, serverName]));
    receive = receiveClientMessage;
    return 1;
  }

  function receiveClientMessage(data) {
    switch (data[0]) {
      case 0: // SetPixelFormat
        if (data.length < 20) return 0;
        format = readPixelFormat(data);
        return 20;
      case 2: { // SetEncodings
        if (data.length < 4) return 0;
        const length = 4 + data.readUInt16BE(2) * 4;
        if (data.length < length) return 0;
        rle = false;
        for (let offset = 4; offset < length; offset += 4) {
          if (data.readInt32BE(offset) === 16) rle = true;
        }
        return length;
      }
      case 3: // FramebufferUpdateRequest
        if (data.length < 10) return 0;
        scheduleUpdate();
        return 10;
      case 4: // KeyEvent
        return data.length >= 8 ? 8 : 0;
      case 5: // PointerEvent
        if (data.length < 6) return 0;
        pointerTile = Math.floor(data.readUInt16BE(2) / tileSize) +
          columns * Math.floor(data.readUInt16BE(4) / tileSize);
        return 6;
      case 6: { // ClientCutText
        if (data.length < 8) return 0;
        const length = 8 + data.readUInt32BE(4);
        if (length > 1024 * 1024) throw new Error('假 AMT 剪贴板包过长');
        return data.length >= length ? length : 0;
      }
      default:
        throw new Error('无效的假 AMT RFB 指令');
    }
  }

  function scheduleUpdate() {
    if (updateTimer) return;
    updateTimer = setTimeout(() => {
      updateTimer = undefined;
      if (socket.destroyed) return;
      socket.write(makeFrame(frame++, pointerTile, format, rle));
      lastUpdate = Date.now();
    }, Math.max(0, 120 - (Date.now() - lastUpdate)));
  }

  return data => receive(data);
}

function readPixelFormat(data) {
  const bits = data[4];
  const max = [data.readUInt16BE(8), data.readUInt16BE(10), data.readUInt16BE(12)];
  const shift = Array.from(data.subarray(14, 17));
  if ((bits !== 8 && bits !== 16) || data[6] !== 0 || data[7] !== 1 ||
      max.some((value, channel) => shift[channel] >= bits || value * 2 ** shift[channel] >= 2 ** bits)) {
    throw new Error('无效的假 AMT 像素格式');
  }
  return { bits, max, shift };
}

function encodePixel(color, format) {
  const grayscale = format.max[1] === 0 && format.max[2] === 0;
  const lightness = color[0] * 0.2126 + color[1] * 0.7152 + color[2] * 0.0722;
  let value = 0;
  for (const [channel, max] of format.max.entries()) {
    const component = grayscale ? lightness : color[channel];
    value |= Math.round(component * max / 255) << format.shift[channel];
  }
  const pixel = Buffer.alloc(format.bits / 8);
  pixel.writeUIntLE(value, 0, pixel.length);
  return pixel;
}

function makeFrame(frame, pointerTile, format, rle) {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(columns * rows, 2);
  const tiles = [header];
  const pixels = new Map();
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const color = tileColor(row, column, frame, pointerTile);
      if (!pixels.has(color)) pixels.set(color, encodePixel(color, format));
      const pixel = pixels.get(color);
      const tile = Buffer.alloc(12);
      tile.writeUInt16BE(column * tileSize, 0);
      tile.writeUInt16BE(row * tileSize, 2);
      tile.writeUInt16BE(tileSize, 4);
      tile.writeUInt16BE(tileSize, 6);
      tile.writeUInt32BE(rle ? 16 : 0, 8);
      tiles.push(tile, rle ? solidRleTile(pixel) : Buffer.alloc(tileSize ** 2 * pixel.length).fill(pixel));
    }
  }
  return Buffer.concat(tiles);
}

function tileColor(row, column, frame, pointerTile) {
  if (row * columns + column === pointerTile) return pointerColor;
  if (row === 0 || row === rows - 1) return bars[column];
  if (row === 2 && column === frame % columns) return marker;
  return background[(row + column) % background.length];
}

function solidRleTile(pixel) {
  // AMT 的 RLE 瓦片用未压缩的 DEFLATE 块，类型 1 代表单色填充。
  const length = 1 + pixel.length;
  const header = Buffer.alloc(10);
  header.writeUInt32BE(5 + length, 0);
  header.writeUInt16LE(length, 5);
  header.writeUInt16LE(0xffff - length, 7);
  header[9] = 1;
  return Buffer.concat([header, pixel]);
}
