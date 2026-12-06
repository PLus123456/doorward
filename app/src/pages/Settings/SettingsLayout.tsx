import type { ReactNode } from 'react';
import { hasRole, useSession } from '../../shell/session';
import { PageHead, SegTabs } from '../../ui';
import type { SegTabItem } from '../../ui';
import styles from './SettingsLayout.module.css';

export type SettingsTab = 'account' | 'security' | 'system';

export interface SettingsLayoutProps {
  activeTab: SettingsTab;
  children: ReactNode;
}

/** 设置页共享外壳：页头与分段子标签 */
export function SettingsLayout({ activeTab, children }: SettingsLayoutProps) {
  const { data: session } = useSession();
  const isAdmin = session ? hasRole(session.user.role, 'admin') : false;

  const tabItems: SegTabItem[] = [
    {
      key: 'account',
      label: '我的账户',
      to: '/settings/account',
      active: activeTab === 'account',
    },
    ...(isAdmin
      ? [
          {
            key: 'security',
            label: '安全',
            to: '/settings/security',
            active: activeTab === 'security',
          },
          {
            key: 'system',
            label: '系统',
            to: '/settings/system',
            active: activeTab === 'system',
          },
        ]
      : []),
  ];

  return (
    <div className={styles.page}>
      <PageHead title="设置" />
      <div className={styles.tabsRow}>
        <SegTabs ariaLabel="设置" items={tabItems} />
      </div>
      <div className={styles.content}>{children}</div>
    </div>
  );
}
