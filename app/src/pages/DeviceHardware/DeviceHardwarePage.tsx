import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import type { DeviceDetail, Hardware, KV } from '@contract';
import { getApi } from '../../api';
import { isApiError } from '../../api/client';
import { DevicePageShell } from '../../shell/DevicePageShell';
import { Button, EmptyState, ErrorState, KVList, Panel, SegTabs, Skeleton } from '../../ui';
import type { KVItem, SegTabItem } from '../../ui';
import styles from './DeviceHardwarePage.module.css';

type HardwareTabKey = 'platform' | 'bios' | 'baseboard' | 'cpu' | 'memory' | 'storage';

const HARDWARE_TABS: ReadonlyArray<{ key: HardwareTabKey; label: string }> = [
  { key: 'platform', label: '平台' },
  { key: 'bios', label: 'BIOS' },
  { key: 'baseboard', label: '主板' },
  { key: 'cpu', label: '处理器' },
  { key: 'memory', label: '内存' },
  { key: 'storage', label: '存储' },
];

const VALID_TABS = new Set<string>(HARDWARE_TABS.map((t) => t.key));

function resolveTab(raw: string | null): HardwareTabKey {
  if (raw && VALID_TABS.has(raw)) {
    return raw as HardwareTabKey;
  }
  return 'platform';
}

function toKvItems(items: KV[]): KVItem[] {
  return items.map((item, idx) => ({
    key: `${item.label}-${idx}`,
    label: item.label,
    value: item.value,
  }));
}

function formatHardwareError(error: unknown): string {
  if (isApiError(error)) {
    return error.message;
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return '无法获取硬件信息，请稍后重试';
}

function renderHardwareBody(activeTab: HardwareTabKey, data: Hardware) {
  if (activeTab === 'platform' || activeTab === 'bios' || activeTab === 'baseboard') {
    const items =
      activeTab === 'platform'
        ? data.platform
        : activeTab === 'bios'
          ? data.bios
          : data.baseboard;

    if (items.length === 0) {
      return (
        <Panel>
          <EmptyState message="暂无硬件信息" />
        </Panel>
      );
    }

    return (
      <Panel>
        <KVList columns={1} items={toKvItems(items)} />
      </Panel>
    );
  }

  const multiMap: Record<'cpu' | 'memory' | 'storage', { groups: KV[][]; prefix: string }> = {
    cpu: { groups: data.processors, prefix: '处理器' },
    memory: { groups: data.memory, prefix: '内存' },
    storage: { groups: data.storage, prefix: '存储' },
  };
  const { groups, prefix } = multiMap[activeTab];

  if (groups.length === 0) {
    return (
      <Panel>
        <EmptyState message="暂无硬件信息" />
      </Panel>
    );
  }

  return (
    <div className={styles.grid}>
      {groups.map((items, idx) => (
        <Panel
          key={`${activeTab}-${idx}`}
          title={`${prefix} ${idx + 1}`}
          className={styles.itemPanel}
        >
          {items.length === 0 ? (
            <EmptyState message="暂无硬件信息" />
          ) : (
            <KVList columns={1} items={toKvItems(items)} />
          )}
        </Panel>
      ))}
    </div>
  );
}

function DeviceHardwareContent({ detail }: { detail: DeviceDetail }) {
  const [searchParams] = useSearchParams();
  const activeTab = resolveTab(searchParams.get('tab'));

  const hardwareQuery = useQuery<Hardware>({
    queryKey: ['hardware', detail.id],
    queryFn: ({ signal }) => getApi().getHardware(detail.id, { signal }),
    staleTime: Infinity,
  });

  const basePath = `/devices/${encodeURIComponent(detail.id)}/hardware`;
  const tabItems: SegTabItem[] = HARDWARE_TABS.map((tab) => ({
    key: tab.key,
    label: tab.label,
    to: `${basePath}?tab=${tab.key}`,
    active: tab.key === activeTab,
  }));

  function renderPanelContent() {
    if (hardwareQuery.isPending) {
      return (
        <Panel>
          <Skeleton lines={5} />
        </Panel>
      );
    }

    if (hardwareQuery.error) {
      return (
        <Panel>
          <ErrorState
            message={formatHardwareError(hardwareQuery.error)}
            onRetry={() => void hardwareQuery.refetch()}
          />
        </Panel>
      );
    }

    if (!hardwareQuery.data) {
      return (
        <Panel>
          <EmptyState message="暂无硬件信息" />
        </Panel>
      );
    }

    return renderHardwareBody(activeTab, hardwareQuery.data);
  }

  return (
    <div className={styles.page}>
      <div className={styles.toolbar}>
        <SegTabs ariaLabel="硬件分类" items={tabItems} />
        <Button
          variant="secondary"
          icon="refresh"
          loading={hardwareQuery.isFetching}
          onClick={() => void hardwareQuery.refetch()}
        >
          刷新
        </Button>
      </div>
      {renderPanelContent()}
    </div>
  );
}

/** 设备硬件信息页 */
export function DeviceHardwarePage() {
  return (
    <DevicePageShell activeTab="hardware">
      {(detail) => <DeviceHardwareContent key={detail.id} detail={detail} />}
    </DevicePageShell>
  );
}
