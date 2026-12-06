import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import type { DeviceDetail } from '@contract';
import { isApiError } from '../api/client';
import { formatAgo } from '../lib/format';
import { setLastDevice } from '../lib/lastDevice';
import { Button, EmptyState, ErrorState, Panel, Skeleton } from '../ui';
import { DeviceHead } from './DeviceHead';
import type { DeviceTabKey } from './DeviceHead';
import { useDeviceDetail } from './devices';
import styles from './DevicePageShell.module.css';

const DEFAULT_DEVICE_REFETCH_MS = 5_000;

export interface DevicePageShellProps {
  activeTab: DeviceTabKey;
  note?: ReactNode;
  refetchInterval?: number | false;
  children: (detail: DeviceDetail) => ReactNode;
}

/** 通用设备页容器：负责读取设备详情、记录最近访问设备、处理加载/404/错误态并渲染 DeviceHead */
export function DevicePageShell({
  activeTab,
  note,
  refetchInterval = DEFAULT_DEVICE_REFETCH_MS,
  children,
}: DevicePageShellProps) {
  const { id } = useParams<{ id: string }>();
  const {
    data: detail,
    dataUpdatedAt,
    isPending,
    isFetching,
    error,
    refetch,
  } = useDeviceDetail(id, { refetchInterval });

  const [, setAgoTick] = useState(0);

  const detailId = detail?.id;
  useEffect(() => {
    if (detailId) {
      setLastDevice(detailId);
    }
  }, [detailId]);

  const isNotFound = isApiError(error) && error.status === 404;
  const hasStaleRefreshError = Boolean(detail && error && !isNotFound);

  // 刷新失败保留旧数据时定时更新「多久以前」显示
  useEffect(() => {
    if (!hasStaleRefreshError) return;
    const timer = window.setInterval(() => {
      setAgoTick((n) => n + 1);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [hasStaleRefreshError]);

  if (!id) {
    return (
      <Panel>
        <EmptyState message="没有这台设备。" />
      </Panel>
    );
  }

  if (isPending) {
    return (
      <Panel>
        <Skeleton width="40%" height={24} />
        <Skeleton lines={3} />
      </Panel>
    );
  }

  if (isNotFound) {
    return (
      <Panel>
        <EmptyState message="没有这台设备。" />
      </Panel>
    );
  }

  if (!detail) {
    if (error) {
      const message = isApiError(error)
        ? error.message
        : error instanceof Error && error.message
          ? error.message
          : '设备信息读不到，请稍后再试。';
      return (
        <Panel>
          <ErrorState message={message} onRetry={() => void refetch()} />
        </Panel>
      );
    }
    return (
      <Panel>
        <EmptyState message="没有这台设备。" />
      </Panel>
    );
  }

  const lastReadIso =
    dataUpdatedAt > 0
      ? new Date(dataUpdatedAt).toISOString()
      : detail.power.checkedAt;
  const agoText = lastReadIso ? formatAgo(lastReadIso) : '刚才';
  const staleMessage = `设备信息读不到，下面是 ${agoText}${agoText.endsWith('前') ? '' : ' '}读到的。`;

  return (
    <>
      <DeviceHead device={detail} activeTab={activeTab} note={note} />
      {hasStaleRefreshError ? (
        <div className={styles.staleBanner} role="status">
          <p className={styles.staleText}>{staleMessage}</p>
          <Button
            variant="secondary"
            loading={isFetching}
            onClick={() => void refetch()}
          >
            再试一次
          </Button>
        </div>
      ) : null}
      {children(detail)}
    </>
  );
}
