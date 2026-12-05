const commands = new Map([
  [0x40, 18], // OpenSession
  [0x42, 8], // CloseSession
  [0x43, 8], // CloseSessionReply
  [0x44, 8], // KeepAlivePing
  [0x45, 8], // KeepAlivePong
  [0x48, 9], // DisableEnableFeatures
  [0x4b, 8], // Heartbeat
  [0x51, 31], // CommandEndResponse
  [0x54, 34], // DataToHost
]);

export function createFakeMedia(socket) {
  let receivedSequence = 0;
  let sentSequence = 0;
  let opened = false;
  let enabled = false;
  const drives = [0xb0, 0xa0];

  function packet(command, length) {
    const reply = Buffer.alloc(length);
    reply[0] = command;
    reply.writeUInt32LE(sentSequence++, 4);
    return reply;
  }

  function readNextDrive() {
    const drive = drives.shift();
    if (drive === undefined) return;
    const request = packet(0x50, 28);
    request[14] = drive;
    request[16] = 0x28; // SCSI READ(10)
    request.writeUInt16BE(1, 23); // 读取扇区 0 的一个块。
    socket.write(request);
  }

  function open() {
    if (opened) throw new Error('假 AMT 镜像会话已打开');
    opened = true;
    const reply = packet(0x41, 30);
    reply[8] = 1;
    reply.writeUInt16LE(8192, 16);
    reply.writeUInt16LE(8192, 18);
    socket.write(reply);
  }

  function setFeatures(type) {
    const reply = packet(0x49, 13);
    reply[8] = type;
    reply.writeUInt32LE(type === 2 ? Number(enabled) * 2 : 1, 9);
    socket.write(reply);
    if (type === 3 && !enabled) {
      enabled = true;
      readNextDrive();
    }
  }

  function receive(data) {
    const command = data[0];
    let length = commands.get(command);
    if (length === undefined || (!opened && command !== 0x40)) {
      throw new Error('无效的假 AMT 镜像指令');
    }
    if (data.length < length) return 0;
    if (command === 0x48 && data[8] === 3) length = 13;
    if (command === 0x54) length += data.readUInt16LE(9);
    if (data.length < length) return 0;
    if (data.readUInt32LE(4) !== receivedSequence++) throw new Error('无效的假 AMT 镜像序列号');

    switch (command) {
      case 0x40:
        open();
        break;
      case 0x42:
        socket.end(packet(0x43, 8));
        break;
      case 0x43:
        socket.end();
        break;
      case 0x44:
        socket.write(packet(0x45, 8));
        break;
      case 0x48:
        setFeatures(data[8]);
        break;
      case 0x51:
        // 未挂载被请求的驱动器时，客户端会返回状态并允许继续读另一种介质。
        if (enabled) readNextDrive();
        break;
      case 0x54:
        if (enabled && (data[3] & 2)) readNextDrive();
        break;
    }
    return length;
  }

  return receive;
}
