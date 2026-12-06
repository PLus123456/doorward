import { Link, useParams } from 'react-router-dom';
import type { DeviceDetail } from '@contract';
import { getLegacyPlaceholder } from '../../sdk';
import { DevicePageShell } from '../../shell/DevicePageShell';
import { Button, EmptyState, Icon, Panel } from '../../ui';
import { findAdvancedPanel } from './panels';
import styles from './DeviceAdvancedPanelPage.module.css';

function DeviceAdvancedPanelContent({ detail }: { detail: DeviceDetail }) {
  const { panel } = useParams<{ panel: string }>();
  const item = findAdvancedPanel(panel);
  const backTo = `/devices/${encodeURIComponent(detail.id)}/advanced`;

  if (!item) {
    return (
      <Panel>
        <EmptyState
          message="没有这个高级设置项。"
          action={
            <Button variant="secondary" to={backTo}>
              返回高级
            </Button>
          }
        />
      </Panel>
    );
  }

  const placeholderText = getLegacyPlaceholder();
  const iframeSrc = `/legacy/?device=${encodeURIComponent(detail.id)}&panel=${item.panel}&embed=1`;

  return (
    <div className={styles.page}>
      <div className={styles.backRow}>
        <Link to={backTo} className={styles.backLink}>
          <Icon name="chevron-left" />
          <span>高级</span>
        </Link>
        <h2 className={styles.panelTitle}>{item.name}</h2>
      </div>

      {placeholderText ? (
        <div className={styles.mockPlaceholder} role="status">
          {placeholderText}
        </div>
      ) : (
        <iframe className={styles.frame} src={iframeSrc} title={item.name} />
      )}
    </div>
  );
}

/** 嵌原版高级配置子页 */
export function DeviceAdvancedPanelPage() {
  return (
    <DevicePageShell activeTab="advanced">
      {(detail) => <DeviceAdvancedPanelContent detail={detail} />}
    </DevicePageShell>
  );
}
