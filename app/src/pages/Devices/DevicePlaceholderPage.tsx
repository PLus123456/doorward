import { DevicePageShell } from '../../shell/DevicePageShell';
import type { DeviceTabKey } from '../../shell/DeviceHead';
import { Panel } from '../../ui';

export interface DevicePlaceholderPageProps {
  tab: DeviceTabKey;
  section: string;
}

/** 尚未实现的设备子页占位（复用真实 DeviceHead 与 404 处理） */
export function DevicePlaceholderPage({ tab, section }: DevicePlaceholderPageProps) {
  return (
    <DevicePageShell activeTab={tab}>
      {() => (
        <Panel title={section}>
          <p style={{ margin: 0, color: 'var(--fg-3)' }}>{`${section} 页面内容将在后续任务实现。`}</p>
        </Panel>
      )}
    </DevicePageShell>
  );
}
