import { Link } from 'react-router-dom';
import type { DeviceDetail } from '@contract';
import { DevicePageShell } from '../../shell/DevicePageShell';
import { Icon } from '../../ui';
import { ADVANCED_PANEL_GROUPS } from './panels';
import styles from './DeviceAdvancedPage.module.css';

function DeviceAdvancedContent({ detail }: { detail: DeviceDetail }) {
  const basePath = `/devices/${encodeURIComponent(detail.id)}/advanced`;

  return (
    <div className={styles.page}>
      <p className={styles.notice}>
        这里是原版界面，改的是 AMT 自己的配置。改错了可能连不上这台机器。
      </p>

      {ADVANCED_PANEL_GROUPS.map((group) => (
        <section key={group.title} className={styles.group}>
          <h2 className={styles.groupTitle}>{group.title}</h2>
          <div className={styles.grid}>
            {group.items.map((item) => (
              <Link
                key={item.panel}
                to={`${basePath}/${item.panel}`}
                className={styles.tile}
              >
                <span className={styles.tileBody}>
                  <span className={styles.tileTitle}>{item.name}</span>
                  <span className={styles.tileDesc}>{item.description}</span>
                </span>
                <span className={styles.tileArrow}>
                  <Icon name="chevron-right" />
                </span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

/** 高级入口页 */
export function DeviceAdvancedPage() {
  return (
    <DevicePageShell activeTab="advanced">
      {(detail) => <DeviceAdvancedContent detail={detail} />}
    </DevicePageShell>
  );
}
