import type { ReactNode } from 'react';
import type { DeviceDetail } from '@contract';
import { deviceStatus } from '../lib/words';
import { SegTabs, StatusBadge } from '../ui';
import type { SegTabItem } from '../ui';
import { PowerControl } from './PowerControl';
import { hasRole, useSession } from './session';
import styles from './DeviceHead.module.css';

export type DeviceTabKey =
  | 'overview'
  | 'desktop'
  | 'terminal'
  | 'hardware'
  | 'logs'
  | 'advanced';

export interface DeviceHeadProps {
  device: DeviceDetail;
  activeTab: DeviceTabKey;
  note?: ReactNode;
  loadingActions?: boolean;
}

/** 设备页头：第一行显示名称、状态、型号与版本及电源菜单，第二行显示栏目分段标签与右侧说明 */
export function DeviceHead({
  device,
  activeTab,
  note,
  loadingActions,
}: DeviceHeadProps) {
  const { data: session } = useSession();
  const role = session?.user.role;
  const status = deviceStatus(device);

  const model = device.overview?.model;
  const amtVersion = device.amtVersion;
  let subtitle: string | null = null;
  if (model && amtVersion) {
    subtitle = `${model} · AMT ${amtVersion}`;
  } else if (amtVersion) {
    subtitle = `AMT ${amtVersion}`;
  } else if (model) {
    subtitle = model;
  }

  const encId = encodeURIComponent(device.id);
  const tabs: SegTabItem[] = [
    {
      key: 'overview',
      label: '概览',
      to: `/devices/${encId}/overview`,
      active: activeTab === 'overview',
    },
  ];

  if (role && hasRole(role, 'operator')) {
    tabs.push(
      {
        key: 'desktop',
        label: '远程桌面',
        to: `/devices/${encId}/desktop`,
        active: activeTab === 'desktop',
      },
      {
        key: 'terminal',
        label: '串口终端',
        to: `/devices/${encId}/terminal`,
        active: activeTab === 'terminal',
      },
    );
  }

  tabs.push(
    {
      key: 'hardware',
      label: '硬件',
      to: `/devices/${encId}/hardware`,
      active: activeTab === 'hardware',
    },
    {
      key: 'logs',
      label: '日志',
      to: `/devices/${encId}/logs`,
      active: activeTab === 'logs',
    },
  );

  if (role === 'admin') {
    tabs.push({
      key: 'advanced',
      label: '高级',
      to: `/devices/${encId}/advanced`,
      active: activeTab === 'advanced',
    });
  }

  const hasNote = note !== undefined && note !== null && note !== false && note !== '';

  return (
    <div className={styles.head}>
      <div className={styles.topRow}>
        <div className={styles.identity}>
          <h1 className={styles.title}>{device.name}</h1>
          <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
          {subtitle !== null && <span className={styles.subtitle}>{subtitle}</span>}
        </div>
        <PowerControl
          device={device}
          availablePowerActions={device.availablePowerActions}
          loadingActions={loadingActions}
        />
      </div>

      <div className={styles.tabRow}>
        <SegTabs ariaLabel="这台设备" items={tabs} />
        {hasNote && <span className={styles.note}>{note}</span>}
      </div>
    </div>
  );
}
