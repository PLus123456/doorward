import { isIP } from 'node:net';
import { cleanText } from './inventory.mjs';
import { boolean, children, field, integer, value } from './soap.mjs';
import { AmtError } from './transport.mjs';

const maxRecords = 4096;
const eventEntities = {
  3: '处理器', 4: '磁盘', 6: '系统管理模块', 7: '主板', 8: '内存', 10: '电源', 23: '机箱', 29: '散热风扇',
  33: '系统管理软件', 34: 'BIOS', 35: 'Intel ME', 38: 'Intel ME', 40: '电池', 46: '管理控制器固件',
};
const firmwareErrors = {
  1: '未检测到内存', 2: '内存无法使用', 3: '存储设备发生不可恢复的错误', 4: '主板发生不可恢复的错误',
  6: '磁盘控制器发生不可恢复的错误', 8: '未找到可移动启动介质', 10: '未检测到显示设备', 11: 'BIOS ROM 已损坏',
};
const firmwareProgress = {
  1: '正在初始化内存', 2: '正在初始化和检查磁盘', 5: '进入 BIOS 设置', 6: '正在配置 USB',
  9: '正在初始化显示设备', 19: '正在唤醒操作系统', 20: '开始引导操作系统', 21: '正在初始化主板', 26: '正在初始化主处理器',
};
const auditApps = {
  16: '安全管理', 17: '电源和启动', 18: '重定向', 19: '固件更新', 20: 'AMT 审计日志',
  21: '系统时间', 22: '网络管理', 23: '存储管理', 24: '事件管理', 25: '网络过滤',
  26: '代理监控', 27: '无线配置', 28: '网络访问控制', 29: '远程桌面', 30: '用户同意', 32: '屏幕遮挡', 33: '看门狗',
};
const auditEvents = {
  16: ['开始配置', '完成配置', '添加访问控制条目', '修改访问控制条目', '移除访问控制条目', '使用无效凭据',
    '修改访问控制状态', '修改 TLS 状态', '设置 TLS 证书', '移除 TLS 证书', '添加信任证书', '移除信任证书',
    '设置 TLS 预共享密钥', '修改 Kerberos 配置', '修改 Kerberos 密钥', '重置闪存计数', '修改电源策略',
    '设置认证方式', '切换到管理员控制模式', '开始取消配置'],
  17: ['开机', '断电', '电源循环', '硬重启', '设置启动选项', '开始正常关机', '开始正常重启', '开始睡眠', '开始休眠', '触发 NMI'],
  18: ['挂载镜像', '断开镜像', '启用镜像重定向', '禁用镜像重定向', '连接串口终端', '断开串口终端',
    '启用串口重定向', '禁用串口重定向', '连接远程桌面', '断开远程桌面', '启用远程桌面', '禁用远程桌面', '远程桌面凭据验证失败'],
  19: ['更新固件', '固件更新失败'],
  20: ['清空审计日志', '修改审计策略', '停用审计日志', '启用审计日志', '导出审计日志', '恢复审计日志'],
  21: ['设置 AMT 时间'],
  22: ['设置 TCP/IP', '设置主机名', '设置域名', '设置 VLAN', '设置链路策略', '设置 IPv6'],
  23: ['设置全局存储属性', '修改存储访问控制', '修改存储保护策略', '写入存储'],
  24: ['订阅告警', '取消告警订阅', '清空事件日志', '冻结事件日志'],
  27: ['添加无线配置', '移除无线配置', '更新无线配置'],
  29: ['启用远程桌面同意', '停用远程桌面同意', '修改远程桌面凭据', '远程桌面同意成功', '远程桌面同意失败'],
  30: ['修改用户同意策略', '提交同意码', '无法发起用户同意'],
};

function invalidLog() {
  return new AmtError('amt_error', 'AMT 返回的日志记录不完整。');
}

function binaryRecord(text, maximum) {
  const encoded = text?.replace(/\s/g, '') ?? '';
  const match = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded);
  if (!encoded || encoded.length > Math.ceil(maximum / 3) * 4 || !match) throw invalidLog();
  return Buffer.from(encoded, 'base64');
}

export function secondsToIso(seconds) {
  return seconds > 0 && seconds < 0xFFFFFFFF ? new Date(seconds * 1000).toISOString() : null;
}

function parseEvent(node) {
  const data = binaryRecord(value(node), 23);
  if (data.length !== 21) throw invalidLog();
  const time = secondsToIso(data.readUInt32LE(0));
  if (!time) return null;
  const type = data[5];
  const offset = data[7];
  const severity = data[9] >= 16 ? 'critical' : data[9] >= 8 ? 'warning' : 'info';
  let description;
  if (type === 15 && offset === 0) description = firmwareErrors[data[14]] ?? '固件报告错误';
  if (type === 15 && offset === 5) description = firmwareProgress[data[14]] ?? '固件启动进度';
  if (type === 5 && offset === 0) description = '机箱防拆开关触发';
  if (type === 18 && data[13] === 170) description = '软件看门狗触发';
  if (type === 192 && offset === 0 && data[13] === 170 && data[14] === 48) {
    description = ['连接串口终端', '断开串口终端', '挂载镜像', '断开镜像'][data[15]];
  }
  return {
    time, severity, source: eventEntities[data[11]] ?? `硬件实体 ${data[11]}`,
    description: description ?? `传感器类型 ${type}，事件偏移 ${offset}`,
  };
}

function parseSid(bytes) {
  if (bytes.length < 8 || bytes[0] !== 1 || bytes.length !== 8 + 4 * bytes[1]) return null;
  const parts = [bytes[0], bytes.readUIntBE(2, 6)];
  for (let offset = 8; offset < bytes.length; offset += 4) parts.push(bytes.readUInt32LE(offset));
  return `S-${parts.join('-')}`;
}

function parseAudit(node) {
  const data = binaryRecord(value(node), 1024);
  let index = 0;
  function consume(length) {
    if (index + length > data.length) throw invalidLog();
    const part = data.subarray(index, index + length);
    index += length;
    return part;
  }
  const application = consume(2).readUInt16BE();
  const id = consume(2).readUInt16BE();
  const kind = consume(1)[0];
  let initiator = ['HTTP Digest 用户', 'Kerberos 用户', '本地', '默认 KVM 端口'][kind];
  if (!initiator) throw invalidLog();
  if (kind === 0) initiator = cleanText(consume(consume(1)[0]).toString('utf8')) ?? initiator;
  if (kind === 1) {
    consume(4);
    const domain = consume(consume(1)[0]);
    initiator = parseSid(domain) ?? cleanText(domain.toString('utf8')) ?? initiator;
  }
  const time = secondsToIso(consume(4).readUInt32BE());
  if (!time) return null;
  const location = consume(1)[0];
  const ip = consume(consume(1)[0]).toString('ascii').replace(/\x00$/, '');
  const extra = consume(consume(1)[0]);
  const category = auditApps[application] ?? `应用编号 ${application}`;
  const event = (Object.hasOwn(auditEvents, application) ? auditEvents[application][id] : null) ?? `事件编号 ${id}`;

  // 扩展字段不直接透传。它们可能包含访问控制或网络安全设置。
  let detail = category;
  if (application === 30 && id === 1) detail = ['同意成功', '同意失败'][extra[0]] ?? detail;
  return { time, initiator, event, detail, address: location !== 2 && isIP(ip) ? ip : null };
}

function newestFirst(records) {
  return records.sort((left, right) => right.time.localeCompare(left.time));
}

export async function readEvents(channel) {
  const name = 'AMT_MessageLog';
  const first = await channel.invoke(name, 'PositionToFirstRecord');
  const initial = integer(field(first, 'ReturnValue'));
  if (initial === 2) return [];
  if (initial !== 0) throw new AmtError('amt_error');
  let cursor = field(first, 'IterationIdentifier');
  const records = [];
  let seen = 0;

  while (cursor && cursor.length <= 128 && seen < maxRecords) {
    const page = await channel.invoke(name, 'GetRecords', { IterationIdentifier: cursor, MaxReadRecords: Math.min(390, maxRecords - seen) });
    const code = integer(field(page, 'ReturnValue'));
    if (code === 3) return newestFirst(records);
    if (code !== 0) throw new AmtError('amt_error');
    const rawRecords = children(page, 'RecordArray');
    seen += rawRecords.length;
    if (seen > maxRecords) throw invalidLog();
    records.push(...rawRecords.map(parseEvent).filter(Boolean));
    if (boolean(field(page, 'NoMoreRecords')) === true) return newestFirst(records);
    const next = field(page, 'IterationIdentifier');
    if (next === cursor || !rawRecords.length) throw invalidLog();
    cursor = next;
  }
  throw invalidLog();
}

export async function readAudit(channel) {
  const records = [];
  let index = 1;
  let end = maxRecords;
  while (index <= end) {
    const page = await channel.invoke('AMT_AuditLog', 'ReadRecords', { StartIndex: index });
    if (integer(field(page, 'ReturnValue')) !== 0) throw new AmtError('amt_error');
    const total = integer(field(page, 'TotalRecordCount'));
    const rawRecords = children(page, 'EventRecords');
    if (total === null || total > maxRecords || rawRecords.length !== integer(field(page, 'RecordsReturned'))) throw invalidLog();
    end = Math.min(total, end);
    if (index > end) break;
    if (!rawRecords.length) throw invalidLog();
    records.push(...rawRecords.slice(0, end - index + 1).map(parseAudit).filter(Boolean));
    index += rawRecords.length;
  }
  return newestFirst(records);
}
