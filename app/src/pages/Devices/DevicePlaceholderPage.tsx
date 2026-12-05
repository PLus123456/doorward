import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { isApiError } from '../../api/client';
import { setLastDevice } from '../../lib/lastDevice';
import { DeviceFormDialog } from '../../shell/DeviceFormDialog';
import { useDeviceDetail } from '../../shell/devices';
import { PowerControl } from '../../shell/PowerControl';
import { useSession } from '../../shell/session';
import { Button, EmptyState, ErrorState, Panel, Skeleton } from '../../ui';

export interface DevicePlaceholderPageProps {
  section: string;
}

/** 阶段设备页临时占位：写入 amt.lastDevice，右上角放置电源菜单与编辑设备入口（F4 移入页头与概览） */
export function DevicePlaceholderPage({ section }: DevicePlaceholderPageProps) {
  const { id } = useParams();
  const { data: session } = useSession();
  const { data: detail, isPending, error, refetch } = useDeviceDetail(id);
  const [editOpen, setEditOpen] = useState(false);

  useEffect(() => {
    if (id) {
      setLastDevice(id);
    }
  }, [id]);

  if (isPending) {
    return (
      <Panel>
        <Skeleton width="35%" height={24} />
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
    const message = isApiError(error) ? error.message : '设备信息读不到，请稍后再试。';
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

  const isAdmin = session?.user.role === 'admin';

  return (
    <>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
        }}
      >
        <h1 style={{ margin: 0, fontSize: 'var(--fs-h1)', fontWeight: 700 }}>
          {`${detail.name} · ${section}`}
        </h1>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
          {isAdmin && (
            <Button variant="secondary" onClick={() => setEditOpen(true)}>
              编辑设备
            </Button>
          )}
          <PowerControl
            device={detail}
            availablePowerActions={detail.availablePowerActions}
            loadingActions={false}
          />
        </div>
      </div>

      <Panel title={section}>
        <p style={{ margin: 0, color: 'var(--fg-3)' }}>{`${section} 页面内容将在后续任务实现。`}</p>
      </Panel>

      {isAdmin && (
        <DeviceFormDialog
          open={editOpen}
          onClose={() => setEditOpen(false)}
          device={detail}
        />
      )}
    </>
  );
}
