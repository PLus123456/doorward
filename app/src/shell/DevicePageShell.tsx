import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import type { DeviceDetail } from '@contract';
import { isApiError } from '../api/client';
import { setLastDevice } from '../lib/lastDevice';
import { EmptyState, ErrorState, Panel, Skeleton } from '../ui';
import { DeviceHead } from './DeviceHead';
import type { DeviceTabKey } from './DeviceHead';
import { useDeviceDetail } from './devices';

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
  refetchInterval,
  children,
}: DevicePageShellProps) {
  const { id } = useParams<{ id: string }>();
  const {
    data: detail,
    isPending,
    error,
    refetch,
  } = useDeviceDetail(id, { refetchInterval });

  const detailId = detail?.id;
  useEffect(() => {
    if (detailId) {
      setLastDevice(detailId);
    }
  }, [detailId]);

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

  if (error) {
    if (isApiError(error) && error.status === 404) {
      return (
        <Panel>
          <EmptyState message="没有这台设备。" />
        </Panel>
      );
    }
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

  if (!detail) {
    return (
      <Panel>
        <EmptyState message="没有这台设备。" />
      </Panel>
    );
  }

  return (
    <>
      <DeviceHead device={detail} activeTab={activeTab} note={note} />
      {children(detail)}
    </>
  );
}
