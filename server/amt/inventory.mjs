import { child, field, integer, optional } from './soap.mjs';

const formFactor = { 8: '专用卡', 9: 'DIMM', 13: 'SO-DIMM', 15: 'FB-DIMM' };
const memoryType = { 20: 'DDR', 21: 'DDR2', 24: 'DDR3', 26: 'DDR4', 27: 'LPDDR', 28: 'LPDDR2', 29: 'LPDDR3', 30: 'LPDDR4', 34: 'DDR5', 35: 'LPDDR5' };
const cpuStatus = { 1: '已启用', 2: '用户已禁用', 3: 'BIOS 已禁用', 4: '空闲', 5: '其他' };

export function cleanText(text) {
  return text?.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 512) || null;
}

function property(instance, name) {
  return cleanText(field(instance, name));
}

function rows(fields) {
  return Object.entries(fields).filter(([, value]) => value !== null && value !== undefined).map(([label, value]) => ({ label, value }));
}

function size(text, multiplier) {
  if (text === null || !/^\d{1,20}$/.test(text)) return null;
  const bytes = BigInt(text) * multiplier;
  return `${bytes / 1048576n} MiB`;
}

function speed(text) {
  const numeric = integer(text);
  return numeric > 0 ? `${numeric} MHz` : null;
}

function releaseDate(bios) {
  const date = property(child(bios, 'ReleaseDate'), 'Datetime') ?? property(bios, 'ReleaseDate');
  const match = date?.match(/^(\d{4})-?(\d{2})-?(\d{2})/);
  if (!match) return null;
  const isoDay = `${match[1]}-${match[2]}-${match[3]}`;
  const timestamp = Date.parse(isoDay);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().startsWith(isoDay) ? isoDay : null;
}

export function readModel(chassis) {
  return property(chassis, 'Model');
}

export async function readHardware(channel) {
  const chassis = await channel.get('CIM_Chassis');
  const bios = await optional(channel.get('CIM_BIOSElement'));
  const baseboard = await optional(channel.get('CIM_Card'));
  const system = await optional(channel.get('CIM_ComputerSystemPackage'));
  const processors = await optional(channel.enumerate('CIM_Processor'), []);
  const modules = await optional(channel.enumerate('CIM_PhysicalMemory'), []);
  const drives = await optional(channel.enumerate('CIM_MediaAccessDevice'), []);

  return {
    platform: rows({
      '型号': readModel(chassis), '制造商': property(chassis, 'Manufacturer'), '版本': property(chassis, 'Version'),
      '序列号': property(chassis, 'SerialNumber'), '系统 ID': property(system, 'PlatformGUID'),
    }),
    bios: rows({
      '厂商': property(bios, 'Manufacturer'), '版本': property(bios, 'SoftwareElementID') ?? property(bios, 'Version'), '发布日期': releaseDate(bios),
    }),
    baseboard: rows({
      '制造商': property(baseboard, 'Manufacturer'), '型号': property(baseboard, 'Model'), '版本': property(baseboard, 'Version'),
      '序列号': property(baseboard, 'SerialNumber'), '资产标签': property(baseboard, 'Tag'),
    }),
    processors: processors.map((processor) => rows({
      '处理器': property(processor, 'Model') ?? property(processor, 'ElementName') ?? property(processor, 'DeviceID'),
      '制造商': property(processor, 'Manufacturer'), '最高频率': speed(field(processor, 'MaxClockSpeed')),
      '当前频率': speed(field(processor, 'CurrentClockSpeed')), '核心数': property(processor, 'NumberOfEnabledCores'),
      '逻辑处理器数': property(processor, 'NumberOfLogicalProcessors'), '状态': cpuStatus[field(processor, 'CPUStatus')],
    })).filter((item) => item.length),
    memory: modules.map((module) => rows({
      '插槽': property(module, 'BankLabel'), '制造商': property(module, 'Manufacturer'), '序列号': property(module, 'SerialNumber'),
      '容量': size(field(module, 'Capacity'), 1n), '外形': formFactor[field(module, 'FormFactor')],
      '类型': memoryType[field(module, 'MemoryType')], '部件编号': property(module, 'PartNumber'), '资产标签': property(module, 'Tag'),
    })).filter((item) => item.length),
    storage: drives.map((drive) => rows({
      '型号': property(drive, 'Model') ?? property(drive, 'ElementName'), '设备标识': property(drive, 'DeviceID'),
      '序列号': property(drive, 'SerialNumber'), '容量': size(field(drive, 'MaxMediaSize'), 1000n),
    })).filter((item) => item.length),
  };
}
