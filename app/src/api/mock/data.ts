import type {
  ActiveSession,
  AmtAuditRecord,
  AmtEvent,
  AuditRecord,
  AuditType,
  Device,
  DeviceOverview,
  Hardware,
  LoginSession,
  Settings,
  SystemInfo,
  User,
} from '@contract';

export function agoSec(sec: number): string {
  return new Date(Date.now() - sec * 1000).toISOString();
}

export function agoMin(min: number): string {
  return agoSec(min * 60);
}

export function agoHours(hours: number): string {
  return agoSec(hours * 3600);
}

export function agoDays(days: number): string {
  return agoSec(days * 86400);
}

export interface MockDeviceRecord {
  device: Omit<Device, 'activeSessions'>;
  overview: DeviceOverview | null;
  overviewError: string | null;
  ignorePowerChange?: boolean;
  disablePowerOn?: boolean;
}

export interface MockUserRecord extends User {
  password: string;
  mustChangePassword: boolean;
  mustEnrollTotp: boolean;
}

export function createInitialDevices(): MockDeviceRecord[] {
  return [
    {
      device: {
        id: 'dev-lab',
        name: '实验室主机',
        note: '',
        host: '198.51.100.19',
        port: 16992,
        tls: false,
        amtUser: 'admin',
        hasPassword: true,
        reachable: true,
        power: { state: 'on', checkedAt: agoSec(8) },
        amtVersion: '12.0.94',
        lastConnectedAt: agoMin(12),
        createdAt: agoDays(45),
      },
      overview: {
        hostname: 'lab-pc',
        model: 'HP EliteDesk 800 G4 DM',
        controlMode: 'admin',
        consent: 'none',
        features: { desktop: true, terminal: true, media: true },
        network: [
          {
            kind: 'wired',
            mac: '00:00:5e:00:53:19',
            ip: '198.51.100.19',
            dhcp: false,
            linkUp: true,
          },
        ],
        amtTime: agoSec(8),
      },
      overviewError: null,
    },
    {
      device: {
        id: 'dev-archive',
        name: '归档工作站',
        note: '办公室',
        host: '198.51.100.15',
        port: 16992,
        tls: false,
        amtUser: 'admin',
        hasPassword: true,
        reachable: true,
        power: { state: 'off', checkedAt: agoSec(15) },
        amtVersion: '11.8.50',
        lastConnectedAt: agoHours(5),
        createdAt: agoDays(30),
      },
      overview: {
        hostname: 'archive-ws',
        model: 'ThinkStation P320',
        controlMode: 'admin',
        consent: 'kvm',
        features: { desktop: true, terminal: true, media: true },
        network: [
          {
            kind: 'wired',
            mac: '00:00:5e:00:53:15',
            ip: '198.51.100.15',
            dhcp: false,
            linkUp: true,
          },
        ],
        amtTime: agoSec(15),
      },
      overviewError: null,
    },
    {
      device: {
        id: 'dev-offline',
        name: '机柜测试机',
        note: '机房 B 柜',
        host: '198.51.100.33',
        port: 16992,
        tls: false,
        amtUser: 'admin',
        hasPassword: true,
        reachable: false,
        power: { state: 'unknown', checkedAt: agoSec(45) },
        amtVersion: '12.0.70',
        lastConnectedAt: agoDays(3),
        createdAt: agoDays(20),
      },
      overview: null,
      overviewError: '连接 198.51.100.33:16992 超时，设备未响应。',
    },
    {
      device: {
        id: 'dev-stale',
        name: '备用工作站',
        note: '状态十分钟前读取；发电源命令后 30 秒不变演示',
        host: '198.51.100.44',
        port: 16993,
        tls: true,
        amtUser: 'admin',
        hasPassword: true,
        reachable: true,
        power: { state: 'on', checkedAt: agoMin(10) },
        amtVersion: '15.0.35',
        lastConnectedAt: agoDays(1),
        createdAt: agoDays(10),
      },
      overview: {
        hostname: 'backup-ws',
        model: 'Dell OptiPlex 7090',
        controlMode: 'admin',
        consent: 'none',
        features: { desktop: true, terminal: true, media: true },
        network: [
          {
            kind: 'wired',
            mac: '00:00:5e:00:53:44',
            ip: '198.51.100.44',
            dhcp: true,
            linkUp: true,
          },
        ],
        amtTime: agoMin(10),
      },
      overviewError: null,
      ignorePowerChange: true,
    },
  ];
}

export function createInitialActiveSessions(): ActiveSession[] {
  return [
    {
      id: 'act-1',
      kind: 'desktop',
      user: 'admin',
      deviceId: 'dev-lab',
      deviceName: '实验室主机',
      since: agoMin(12),
      ip: '198.51.100.50',
    },
  ];
}

export function createInitialUsers(): MockUserRecord[] {
  return [
    {
      id: 'usr-admin',
      username: 'admin',
      displayName: 'Alex',
      role: 'admin',
      disabled: false,
      totpEnabled: true,
      lastLoginAt: agoMin(20),
      createdAt: agoDays(90),
      password: 'mock',
      mustChangePassword: false,
      mustEnrollTotp: false,
    },
    {
      id: 'usr-operator',
      username: 'operator',
      displayName: '值班',
      role: 'operator',
      disabled: false,
      totpEnabled: true,
      lastLoginAt: agoHours(3),
      createdAt: agoDays(60),
      password: 'mock',
      mustChangePassword: false,
      mustEnrollTotp: false,
    },
    {
      id: 'usr-viewer',
      username: 'viewer',
      displayName: '访客',
      role: 'viewer',
      disabled: false,
      totpEnabled: false,
      lastLoginAt: agoDays(2),
      createdAt: agoDays(30),
      password: 'mock',
      mustChangePassword: false,
      mustEnrollTotp: false,
    },
  ];
}

export function createInitialLoginSessions(): LoginSession[] {
  return [
    {
      id: 'ls-1',
      createdAt: agoHours(2),
      lastSeenAt: agoSec(10),
      ip: '198.51.100.50',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      current: true,
    },
    {
      id: 'ls-2',
      createdAt: agoDays(1),
      lastSeenAt: agoHours(6),
      ip: '198.51.100.88',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Firefox/133.0',
      current: false,
    },
  ];
}

export function createInitialSettings(): Settings {
  return {
    idleTimeoutMin: 30,
    maxSessionHours: 12,
    maxLoginFailures: 5,
    lockoutMin: 15,
    requireTotp: false,
    notifyWebhookUrl: '',
    defaultDesktopQuality: 'color64k',
  };
}

export function createSystemInfo(): SystemInfo {
  return {
    version: '0.1.0-mock',
    startedAt: agoDays(5),
    listen: '127.0.0.1:3010',
    https: false,
    allowedTargets: ['198.51.100.0/24'],
    dataDir: '/var/lib/amt-console',
  };
}

export function createMockHardware(deviceName: string): Hardware {
  return {
    platform: [
      { label: '设备名称', value: deviceName },
      { label: '制造商', value: 'HP' },
      { label: '型号', value: 'HP EliteDesk 800 G4 DM' },
      { label: '序列号', value: 'MXL91204AB' },
      { label: 'UUID', value: '4c4c4544-004b-4d10-8038-b5c04f583232' },
    ],
    bios: [
      { label: '厂商', value: 'HP' },
      { label: '版本', value: 'Q21 Ver. 02.24.00' },
      { label: '发布日期', value: '2024-03-14' },
      { label: 'UEFI 启动', value: '已启用' },
    ],
    baseboard: [
      { label: '制造商', value: 'HP' },
      { label: '产品名', value: '83E1' },
      { label: '版本', value: 'KBC Version 07.D2' },
      { label: '序列号', value: 'PHGTC021X9B042' },
    ],
    processors: [
      [
        { label: '插槽', value: 'CPU1' },
        { label: '型号', value: 'Intel Core i7-8700T @ 2.40GHz' },
        { label: '核心 / 线程', value: '6 核 / 12 线程' },
        { label: '当前频率', value: '2400 MHz' },
        { label: '状态', value: '正常' },
      ],
      [
        { label: '插槽', value: 'CPU2（虚拟插槽示例）' },
        { label: '型号', value: 'Intel Core i7-8700T @ 2.40GHz' },
        { label: '核心 / 线程', value: '6 核 / 12 线程' },
        { label: '当前频率', value: '2400 MHz' },
        { label: '状态', value: '正常' },
      ],
    ],
    memory: [
      [
        { label: '插槽', value: 'DIMM1' },
        { label: '容量', value: '16 GB' },
        { label: '类型', value: 'DDR4' },
        { label: '速率', value: '2666 MT/s' },
        { label: '厂商', value: 'Samsung' },
      ],
      [
        { label: '插槽', value: 'DIMM2' },
        { label: '容量', value: '16 GB' },
        { label: '类型', value: 'DDR4' },
        { label: '速率', value: '2666 MT/s' },
        { label: '厂商', value: 'Samsung' },
      ],
    ],
    storage: [
      [
        { label: '型号', value: 'SAMSUNG MZVLW512HMJP-000H1' },
        { label: '接口', value: 'NVMe PCIe' },
        { label: '容量', value: '512 GB' },
        { label: '序列号', value: 'S357NX0K801234' },
      ],
      [
        { label: '型号', value: 'WDC WD10SPZX-60Z10T0' },
        { label: '接口', value: 'SATA 6Gb/s' },
        { label: '容量', value: '1000 GB' },
        { label: '序列号', value: 'WD-WX31A88P9102' },
      ],
    ],
  };
}

export function createInitialAuditRecords(): AuditRecord[] {
  const templates: Array<{
    user: string | null;
    ip: string;
    type: AuditType;
    deviceId: string | null;
    deviceName: string | null;
    summary: string;
    ok: boolean;
    details: Record<string, unknown>;
  }> = [
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'session.start',
      deviceId: 'dev-lab',
      deviceName: '实验室主机',
      summary: '打开 实验室主机 远程桌面',
      ok: true,
      details: { kind: 'desktop', deviceId: 'dev-lab', quality: 'color64k' },
    },
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'login.ok',
      deviceId: null,
      deviceName: null,
      summary: 'admin 登录成功（已过两步验证）',
      ok: true,
      details: { method: 'password+totp' },
    },
    {
      user: 'operator',
      ip: '198.51.100.62',
      type: 'power',
      deviceId: 'dev-archive',
      deviceName: '归档工作站',
      summary: '让 归档工作站 正常关机',
      ok: true,
      details: { action: 'off-soft', previousState: 'on' },
    },
    {
      user: 'operator',
      ip: '198.51.100.62',
      type: 'session.end',
      deviceId: 'dev-archive',
      deviceName: '归档工作站',
      summary: '断开 归档工作站 串口终端（持续 8 分钟）',
      ok: true,
      details: { kind: 'terminal', durationSec: 480 },
    },
    {
      user: 'operator',
      ip: '198.51.100.62',
      type: 'session.start',
      deviceId: 'dev-archive',
      deviceName: '归档工作站',
      summary: '打开 归档工作站 串口终端',
      ok: true,
      details: { kind: 'terminal', deviceId: 'dev-archive' },
    },
    {
      user: 'viewer',
      ip: '198.51.100.77',
      type: 'denied',
      deviceId: 'dev-lab',
      deviceName: '实验室主机',
      summary: '尝试让 实验室主机 强制断电被拒绝（权限不足）',
      ok: false,
      details: { reason: 'forbidden', requiredRole: 'operator', action: 'off-hard' },
    },
    {
      user: null,
      ip: '198.51.100.99',
      type: 'login.fail',
      deviceId: null,
      deviceName: null,
      summary: '尝试登录 admin 失败：密码不对',
      ok: false,
      details: { username: 'admin', reason: 'bad_credentials' },
    },
    {
      user: null,
      ip: '198.51.100.99',
      type: 'login.locked',
      deviceId: null,
      deviceName: null,
      summary: '来自 198.51.100.99 的登录因连续输错被锁定 15 分钟',
      ok: false,
      details: { failures: 5, lockoutMin: 15 },
    },
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'settings.update',
      deviceId: null,
      deviceName: null,
      summary: '更新了安全设置（无操作退出 30 分钟）',
      ok: true,
      details: { changed: { idleTimeoutMin: 30 } },
    },
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'device.update',
      deviceId: 'dev-stale',
      deviceName: '备用工作站',
      summary: '修改了 备用工作站 的连接配置',
      ok: true,
      details: { tls: true, port: 16993 },
    },
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'device.create',
      deviceId: 'dev-stale',
      deviceName: '备用工作站',
      summary: '添加了设备 备用工作站（198.51.100.44）',
      ok: true,
      details: { host: '198.51.100.44', port: 16993, tls: true },
    },
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'user.create',
      deviceId: null,
      deviceName: null,
      summary: '创建了用户 访客（viewer）',
      ok: true,
      details: { username: 'viewer', role: 'viewer' },
    },
    {
      user: 'operator',
      ip: '198.51.100.62',
      type: 'account.password',
      deviceId: null,
      deviceName: null,
      summary: 'operator 修改了自己的登录密码',
      ok: true,
      details: { revokedOtherSessions: 1 },
    },
    {
      user: 'operator',
      ip: '198.51.100.62',
      type: 'account.totp',
      deviceId: null,
      deviceName: null,
      summary: 'operator 开启了两步验证',
      ok: true,
      details: { action: 'enable' },
    },
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'power',
      deviceId: 'dev-lab',
      deviceName: '实验室主机',
      summary: '让 实验室主机 重启',
      ok: true,
      details: { action: 'reset' },
    },
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'session.start',
      deviceId: 'dev-lab',
      deviceName: '实验室主机',
      summary: '为 实验室主机 挂载镜像',
      ok: true,
      details: { kind: 'media', cdrom: 'debian-12.iso' },
    },
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'session.end',
      deviceId: 'dev-lab',
      deviceName: '实验室主机',
      summary: '卸载了 实验室主机 的挂载镜像',
      ok: true,
      details: { kind: 'media', reads: 42 },
    },
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'user.update',
      deviceId: null,
      deviceName: null,
      summary: '更新了用户 值班 的显示名',
      ok: true,
      details: { username: 'operator', displayName: '值班' },
    },
    {
      user: 'operator',
      ip: '198.51.100.62',
      type: 'logout',
      deviceId: null,
      deviceName: null,
      summary: 'operator 退出了登录',
      ok: true,
      details: {},
    },
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'device.delete',
      deviceId: null,
      deviceName: '旧测试机',
      summary: '删除了设备 旧测试机（198.51.100.90）',
      ok: true,
      details: { host: '198.51.100.90' },
    },
    {
      user: 'admin',
      ip: '198.51.100.50',
      type: 'advanced.op',
      deviceId: 'dev-lab',
      deviceName: '实验室主机',
      summary: '在高级控制台修改了 实验室主机 的网络设置',
      ok: true,
      details: { resource: 'AMT_EthernetPortSettings', action: 'Put' },
    },
  ];

  const out: AuditRecord[] = [];
  for (let i = 0; i < 40; i++) {
    const tpl = templates[i % templates.length];
    out.push({
      id: `aud-${40 - i}`,
      time: agoMin(12 + i * 37),
      user: tpl.user,
      ip: tpl.ip,
      type: tpl.type,
      deviceId: tpl.deviceId,
      deviceName: tpl.deviceName,
      summary: tpl.summary,
      ok: tpl.ok,
      details: { ...tpl.details, seq: 40 - i },
    });
  }
  return out;
}

export function createMockAmtEvents(): AmtEvent[] {
  const templates: Array<Omit<AmtEvent, 'time'>> = [
    {
      severity: 'info',
      source: '电源管理',
      description: '系统从关机状态开机（AMT 远程指令）',
    },
    {
      severity: 'info',
      source: '远程桌面',
      description: '管理员建立远程桌面连接',
    },
    {
      severity: 'warning',
      source: '温度传感器',
      description: '处理器封装温度一度达到 82°C，已回落至正常范围',
    },
    {
      severity: 'info',
      source: 'BIOS',
      description: '开机自检完成，耗时 4.2 秒',
    },
    {
      severity: 'critical',
      source: '看门狗',
      description: 'Agent Presence 超时未收到心跳，已记录告警',
    },
    {
      severity: 'warning',
      source: '认证安全',
      description: '收到一次无效的 Digest 认证请求（来源 198.51.100.88）',
    },
    {
      severity: 'info',
      source: '网络接口',
      description: '有线网卡链路已连接（1000 Mbps 全双工）',
    },
    {
      severity: 'info',
      source: '时间同步',
      description: 'AMT 内部时钟已与跳板机同步',
    },
    {
      severity: 'warning',
      source: '电源供应',
      description: '检测到一次市电波动，系统保持运行',
    },
    {
      severity: 'critical',
      source: '硬件自检',
      description: '内存插槽 DIMM2 曾报告一次可纠正 ECC 事件',
    },
  ];

  const out: AmtEvent[] = [];
  for (let i = 0; i < 20; i++) {
    const tpl = templates[i % templates.length];
    out.push({
      time: agoHours(i * 3 + 1),
      severity: tpl.severity,
      source: tpl.source,
      description: tpl.description,
    });
  }
  return out;
}

export function createMockAmtAudit(): AmtAuditRecord[] {
  const templates: Array<Omit<AmtAuditRecord, 'time'>> = [
    {
      initiator: 'admin',
      event: '远程桌面会话启动',
      detail: '通过跳板机发起远程画面会话',
      address: '198.51.100.28',
    },
    {
      initiator: 'admin',
      event: '电源状态查询',
      detail: '读取当前电源状态为开机',
      address: '198.51.100.28',
    },
    {
      initiator: 'admin',
      event: '串口会话结束',
      detail: '客户端主动关闭串口终端通道',
      address: '198.51.100.28',
    },
    {
      initiator: 'admin',
      event: '串口会话启动',
      detail: '打开 AMT 串口重定向通道',
      address: '198.51.100.28',
    },
    {
      initiator: 'admin',
      event: '下发电源命令',
      detail: '执行正常关机请求，固件已受理',
      address: '198.51.100.28',
    },
    {
      initiator: 'SYSTEM',
      event: '固件时间校准',
      detail: '设置 AMT RTC 时钟为当前 UTC 时间',
      address: null,
    },
    {
      initiator: 'admin',
      event: '镜像挂载会话',
      detail: '启用光盘镜像只读转发',
      address: '198.51.100.28',
    },
    {
      initiator: 'admin',
      event: '读取硬件清单',
      detail: '查询 SMBIOS 处理器与内存信息',
      address: '198.51.100.28',
    },
    {
      initiator: 'admin',
      event: 'WS-Man 连接认证',
      detail: '管理凭据校验通过',
      address: '198.51.100.28',
    },
    {
      initiator: 'admin',
      event: '读取事件日志',
      detail: '导出最近 15 条硬件事件记录',
      address: '198.51.100.28',
    },
  ];

  const out: AmtAuditRecord[] = [];
  for (let i = 0; i < 20; i++) {
    const tpl = templates[i % templates.length];
    out.push({
      time: agoHours(i * 2 + 1),
      initiator: tpl.initiator,
      event: tpl.event,
      detail: tpl.detail,
      address: tpl.address,
    });
  }
  return out;
}

export const MOCK_QR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120" role="img" aria-label="两步验证二维码">
  <rect width="120" height="120" fill="#ffffff"/>
  <rect x="10" y="10" width="30" height="30" fill="#15181d"/>
  <rect x="15" y="15" width="20" height="20" fill="#ffffff"/>
  <rect x="20" y="20" width="10" height="10" fill="#15181d"/>
  <rect x="80" y="10" width="30" height="30" fill="#15181d"/>
  <rect x="85" y="15" width="20" height="20" fill="#ffffff"/>
  <rect x="90" y="20" width="10" height="10" fill="#15181d"/>
  <rect x="10" y="80" width="30" height="30" fill="#15181d"/>
  <rect x="15" y="85" width="20" height="20" fill="#ffffff"/>
  <rect x="20" y="90" width="10" height="10" fill="#15181d"/>
  <rect x="48" y="14" width="8" height="8" fill="#15181d"/>
  <rect x="64" y="14" width="8" height="8" fill="#15181d"/>
  <rect x="52" y="30" width="12" height="8" fill="#15181d"/>
  <rect x="14" y="50" width="8" height="16" fill="#15181d"/>
  <rect x="30" y="54" width="14" height="8" fill="#15181d"/>
  <rect x="52" y="48" width="16" height="16" fill="#15181d"/>
  <rect x="76" y="52" width="12" height="8" fill="#15181d"/>
  <rect x="96" y="50" width="14" height="14" fill="#15181d"/>
  <rect x="50" y="74" width="10" height="12" fill="#15181d"/>
  <rect x="68" y="76" width="16" height="8" fill="#15181d"/>
  <rect x="92" y="76" width="14" height="12" fill="#15181d"/>
  <rect x="48" y="96" width="18" height="10" fill="#15181d"/>
  <rect x="74" y="92" width="10" height="14" fill="#15181d"/>
  <rect x="92" y="96" width="18" height="10" fill="#15181d"/>
</svg>`;
