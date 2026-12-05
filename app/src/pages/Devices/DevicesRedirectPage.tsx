import { useState } from 'react';
import { Navigate } from 'react-router-dom';
import { isApiError } from '../../api/client';
import { getLastDevice } from '../../lib/lastDevice';
import { DeviceFormDialog } from '../../shell/DeviceFormDialog';
import { sortDevicesByName, useDevices } from '../../shell/devices';
import { useSession } from '../../shell/session';
import { Button, EmptyState, ErrorState, Panel, Skeleton } from '../../ui';

/** /devices 入口页：按上次访问或名称排序跳到设备概览，无设备时显示空状态 */
export function DevicesRedirectPage() {
  const { data: session } = useSession();
  const { data: devices, isPending, error, refetch } = useDevices();
  const [addOpen, setAddOpen] = useState(false);

  if (isPending) {
    return (
      <Panel>
        <Skeleton lines={3} />
      </Panel>
    );
  }

  if (error) {
    const message = isApiError(error)
      ? error.message
      : error instanceof Error && error.message
        ? error.message
        : '设备清单读不到，请稍后再试。';
    return (
      <Panel>
        <ErrorState message={message} onRetry={() => void refetch()} />
      </Panel>
    );
  }

  if (!devices || devices.length === 0) {
    const isAdmin = session?.user.role === 'admin';
    return (
      <>
        <Panel>
          <EmptyState
            message="还没有设备。"
            detail={isAdmin ? undefined : '让管理员先添加设备。'}
            action={
              isAdmin ? (
                <Button variant="primary" icon="plus" onClick={() => setAddOpen(true)}>
                  添加设备
                </Button>
              ) : undefined
            }
          />
        </Panel>
        {isAdmin && (
          <DeviceFormDialog open={addOpen} onClose={() => setAddOpen(false)} />
        )}
      </>
    );
  }

  const lastId = getLastDevice();
  const targetId =
    lastId && devices.some((d) => d.id === lastId)
      ? lastId
      : sortDevicesByName(devices)[0].id;

  return <Navigate to={`/devices/${encodeURIComponent(targetId)}/overview`} replace />;
}
