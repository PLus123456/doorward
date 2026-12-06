import { useQuery } from '@tanstack/react-query';
import type { SystemInfo } from '@contract';
import { getApi } from '../../api';
import { isApiError } from '../../api/client';
import { formatFullTime, formatTime } from '../../lib/format';
import { ErrorState, KVList, Panel, Skeleton } from '../../ui';
import type { KVItem } from '../../ui';
import { SettingsLayout } from './SettingsLayout';
import styles from './SystemSettingsPage.module.css';

const SYSTEM_QUERY_KEY = ['system-info'] as const;

function resolveErrorMessage(err: unknown): string {
  if (isApiError(err)) {
    return err.message;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return '无法获取系统信息，请重试';
}

/** 设置 · 系统页（仅管理员，只读展示） */
export function SystemSettingsPage() {
  const systemQuery = useQuery<SystemInfo>({
    queryKey: SYSTEM_QUERY_KEY,
    queryFn: () => getApi().getSystem(),
  });

  function renderBody() {
    if (systemQuery.isPending) {
      return <Skeleton lines={6} />;
    }

    if (systemQuery.error || !systemQuery.data) {
      return (
        <ErrorState
          message={resolveErrorMessage(systemQuery.error)}
          onRetry={() => void systemQuery.refetch()}
        />
      );
    }

    const sys = systemQuery.data;

    const items: KVItem[] = [
      {
        key: 'version',
        label: '版本',
        value: sys.version,
        mono: true,
      },
      {
        key: 'startedAt',
        label: '启动时间',
        value: <span title={formatFullTime(sys.startedAt)}>{formatTime(sys.startedAt)}</span>,
        mono: true,
      },
      {
        key: 'listen',
        label: '监听地址',
        value: sys.listen,
        mono: true,
      },
      {
        key: 'https',
        label: 'HTTPS',
        value: sys.https ? '是' : '否',
      },
      {
        key: 'allowedTargets',
        label: '允许连接的设备地址',
        value:
          sys.allowedTargets.length === 0 ? (
            '—'
          ) : (
            <div className={styles.targets}>
              {sys.allowedTargets.map((addr, idx) => (
                <div key={`${addr}-${idx}`}>{addr}</div>
              ))}
            </div>
          ),
        mono: sys.allowedTargets.length > 0,
      },
      {
        key: 'dataDir',
        label: '数据目录',
        value: sys.dataDir,
        mono: true,
      },
    ];

    return (
      <>
        <KVList columns={1} items={items} />
        <p className={styles.note}>
          允许连接的设备白名单在服务器配置文件中管理，网页端仅支持查看。
        </p>
      </>
    );
  }

  return (
    <SettingsLayout activeTab="system">
      <Panel title="系统信息">{renderBody()}</Panel>
    </SettingsLayout>
  );
}
