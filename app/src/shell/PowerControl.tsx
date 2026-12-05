import { useState } from 'react';
import type { Device, PowerAction } from '@contract';
import { filterPowerActions } from '../lib/power';
import { deviceStatus } from '../lib/words';
import { Menu } from '../ui';
import type { MenuItem } from '../ui';
import { PowerConfirmDialog } from './PowerConfirmDialog';
import { hasRole, useSession } from './session';
import styles from './PowerControl.module.css';

export interface PowerControlProps {
  device: Device;
  availablePowerActions?: PowerAction[];
  loadingActions?: boolean;
}

/** 设备页头右侧电源菜单与确认弹窗（仅操作员及以上可见） */
export function PowerControl({
  device,
  availablePowerActions,
  loadingActions = false,
}: PowerControlProps) {
  const { data: session } = useSession();
  const [selectedAction, setSelectedAction] = useState<PowerAction | null>(null);

  if (!session || !hasRole(session.user.role, 'operator')) {
    return null;
  }

  const metas = filterPowerActions(availablePowerActions ?? []);
  const basic = metas.filter((m) => m.group === 'basic');
  const boot = metas.filter((m) => m.group === 'boot');

  const items: MenuItem[] = [];
  for (const m of basic) {
    items.push({
      key: m.action,
      label: m.label,
      hint: m.hint,
      danger: Boolean(m.isRed),
      onSelect: () => setSelectedAction(m.action),
    });
  }
  if (basic.length > 0 && boot.length > 0) {
    items.push({ type: 'separator', key: 'power-sep' });
  }
  for (const m of boot) {
    items.push({
      key: m.action,
      label: m.label,
      hint: m.hint,
      danger: Boolean(m.isRed),
      onSelect: () => setSelectedAction(m.action),
    });
  }
  if (!loadingActions && metas.length === 0) {
    items.push({
      key: 'none',
      label: '当前没有可用的电源动作',
      disabled: true,
      onSelect: () => undefined,
    });
  }

  return (
    <>
      <Menu
        width={320}
        align="right"
        ariaLabel="电源"
        header={`现在：${deviceStatus(device).label}`}
        loading={loadingActions}
        label="电源"
        className={styles.wrap}
        triggerProps={{
          variant: 'secondary',
          icon: 'power',
          rightIcon: 'chevron-down',
          className: styles.trigger,
        }}
        items={items}
      />

      <PowerConfirmDialog
        open={selectedAction !== null}
        onClose={() => setSelectedAction(null)}
        device={device}
        action={selectedAction}
      />
    </>
  );
}
