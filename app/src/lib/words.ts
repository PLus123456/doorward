import type {
  AmtEvent,
  DesktopQuality,
  Device,
  DeviceOverview,
  PowerState,
  Role,
  SessionKind,
} from '@contract';

export type StatusTone = 'green' | 'accent' | 'orange' | 'red' | 'idle';

export interface DeviceStatusMeta {
  label: string;
  tone: StatusTone;
  railDotVar: string;
  railTextVar: string;
}

/**
 * 按 UI-SPEC 第 5.3 节顺序判断设备显示状态：
 * 1. reachable === false → 连不上
 * 2. reachable === null  → 还没查过
 * 3. power.state         → 已开机 / 已关机 / 睡眠中 / 已休眠 / 状态未知
 */
export function deviceStatus(device: Pick<Device, 'reachable' | 'power'>): DeviceStatusMeta {
  if (device.reachable === false) {
    return {
      label: '连不上',
      tone: 'red',
      railDotVar: 'var(--rail-red)',
      railTextVar: 'var(--rail-red)',
    };
  }
  if (device.reachable === null) {
    return {
      label: '还没查过',
      tone: 'idle',
      railDotVar: 'var(--rail-idle)',
      railTextVar: 'var(--rail-fg-2)',
    };
  }

  switch (device.power.state) {
    case 'on':
      return {
        label: '已开机',
        tone: 'green',
        railDotVar: 'var(--rail-green)',
        railTextVar: 'var(--rail-green)',
      };
    case 'off':
      return {
        label: '已关机',
        tone: 'idle',
        railDotVar: 'var(--rail-idle)',
        railTextVar: 'var(--rail-fg-2)',
      };
    case 'sleep':
      return {
        label: '睡眠中',
        tone: 'orange',
        railDotVar: 'var(--rail-orange)',
        railTextVar: 'var(--rail-orange)',
      };
    case 'hibernate':
      return {
        label: '已休眠',
        tone: 'idle',
        railDotVar: 'var(--rail-idle)',
        railTextVar: 'var(--rail-fg-2)',
      };
    case 'unknown':
    default:
      return {
        label: '状态未知',
        tone: 'idle',
        railDotVar: 'var(--rail-idle)',
        railTextVar: 'var(--rail-fg-2)',
      };
  }
}

const POWER_STATE_LABELS: Record<PowerState, string> = {
  on: '已开机',
  off: '已关机',
  sleep: '睡眠中',
  hibernate: '已休眠',
  unknown: '状态未知',
};

export function powerStateLabel(state: PowerState): string {
  return POWER_STATE_LABELS[state];
}

const ROLE_LABELS: Record<Role, string> = {
  admin: '管理员',
  operator: '操作员',
  viewer: '只读',
};

export function roleLabel(role: Role): string {
  return ROLE_LABELS[role];
}

const SESSION_KIND_LABELS: Record<SessionKind, string> = {
  desktop: '远程桌面',
  terminal: '串口终端',
  media: '镜像',
  advanced: '高级控制台',
};

export function sessionKindLabel(kind: SessionKind): string {
  return SESSION_KIND_LABELS[kind];
}

const QUALITY_LABELS: Record<DesktopQuality, string> = {
  color64k: '64k 色',
  color256: '256 色',
  gray: '灰度',
};

export function qualityLabel(q: DesktopQuality): string {
  return QUALITY_LABELS[q];
}

const CONTROL_MODE_LABELS: Record<DeviceOverview['controlMode'], string> = {
  admin: '管理员控制模式',
  client: '客户端控制模式',
  unknown: '未知',
};

export function controlModeLabel(m: DeviceOverview['controlMode']): string {
  return CONTROL_MODE_LABELS[m];
}

const CONSENT_LABELS: Record<DeviceOverview['consent'], string> = {
  none: '不需要',
  kvm: '需要',
  all: '需要（包括串口和镜像）',
  unknown: '未知',
};

export function consentLabel(c: DeviceOverview['consent']): string {
  return CONSENT_LABELS[c];
}

const EVENT_SEVERITY_META: Record<
  AmtEvent['severity'],
  { label: string; tone: Extract<StatusTone, 'idle' | 'orange' | 'red'> }
> = {
  info: { label: '一般', tone: 'idle' },
  warning: { label: '要留意', tone: 'orange' },
  critical: { label: '严重', tone: 'red' },
};

export function eventSeverityMeta(s: AmtEvent['severity']): {
  label: string;
  tone: Extract<StatusTone, 'idle' | 'orange' | 'red'>;
} {
  return EVENT_SEVERITY_META[s];
}
