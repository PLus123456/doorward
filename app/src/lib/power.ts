import type { PowerAction } from '@contract';

export type PowerActionGroup = 'basic' | 'boot';

export interface PowerActionMeta {
  action: PowerAction;
  label: string;
  hint?: string;
  danger: boolean;
  isRed?: boolean;
  group: PowerActionGroup;
}

/** 电源动作表，顺序严格与 UI-SPEC 第 6.2 节一致 */
export const POWER_ACTIONS: readonly PowerActionMeta[] = [
  { action: 'on', label: '开机', danger: false, group: 'basic' },
  { action: 'reset', label: '重启', hint: '复位，不通知系统', danger: true, group: 'basic' },
  { action: 'off-soft', label: '正常关机', hint: '让系统自己关', danger: false, group: 'basic' },
  {
    action: 'off-hard',
    label: '强制断电',
    hint: '等于长按电源键',
    danger: true,
    isRed: true,
    group: 'basic',
  },
  { action: 'cycle', label: '断电再开机', danger: true, group: 'basic' },
  { action: 'sleep', label: '睡眠', danger: false, group: 'basic' },
  { action: 'hibernate', label: '休眠', danger: false, group: 'basic' },
  { action: 'on-bios', label: '开机并进入 BIOS 设置', danger: false, group: 'boot' },
  { action: 'reset-bios', label: '重启并进入 BIOS 设置', danger: true, group: 'boot' },
  { action: 'reset-pxe', label: '重启并从网络启动', danger: true, group: 'boot' },
  { action: 'reset-ider-cd', label: '重启并从光盘镜像启动', danger: true, group: 'boot' },
  { action: 'reset-ider-floppy', label: '重启并从软盘镜像启动', danger: true, group: 'boot' },
] as const;

const POWER_ACTION_MAP = new Map<PowerAction, PowerActionMeta>(
  POWER_ACTIONS.map((item) => [item.action, item]),
);

/** 根据动作代号获取电源动作配置 */
export function getPowerActionMeta(action: PowerAction): PowerActionMeta {
  const meta = POWER_ACTION_MAP.get(action);
  if (!meta) {
    throw new Error(`未知电源动作: ${String(action)}`);
  }
  return meta;
}

/** 按规格固定顺序过滤出服务端允许的电源动作 */
export function filterPowerActions(available: readonly PowerAction[]): PowerActionMeta[] {
  const allowed = new Set(available);
  return POWER_ACTIONS.filter((item) => allowed.has(item.action));
}
