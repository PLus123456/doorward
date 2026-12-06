import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import type { AmtAuditRecord, AmtEvent, DeviceDetail, Page } from '@contract';
import { getApi } from '../../api';
import { isApiError } from '../../api/client';
import { formatFullTime, formatTime } from '../../lib/format';
import { eventSeverityMeta } from '../../lib/words';
import { DevicePageShell } from '../../shell/DevicePageShell';
import {
  Button,
  EmptyState,
  ErrorState,
  Pager,
  Panel,
  SegTabs,
  Skeleton,
  StatusBadge,
  Table,
} from '../../ui';
import type { SegTabItem, TableColumn } from '../../ui';
import styles from './DeviceLogsPage.module.css';

type LogTab = 'events' | 'amt-audit';
type DeviceLogPage =
  | { tab: 'events'; records: Page<AmtEvent> }
  | { tab: 'amt-audit'; records: Page<AmtAuditRecord> };

const PAGE_SIZE = 15;

/** 从查询参数解析日志种类，非法值回落到事件日志 */
function parseLogTab(raw: string | null): LogTab {
  return raw === 'amt-audit' ? 'amt-audit' : 'events';
}

/** 从查询参数解析正整数页码，非法或小于等于 0 时回落到 1 */
function parsePage(raw: string | null): number {
  if (!raw || !/^\d+$/.test(raw)) return 1;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

function resolveErrorMessage(error: unknown): string {
  if (isApiError(error)) {
    return error.message;
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return '无法获取日志，请稍后重试';
}

const EVENT_COLUMNS: TableColumn<AmtEvent>[] = [
  {
    key: 'time',
    header: '时间',
    width: '130px',
    render: (row) => (
      <span className={styles.mono} title={formatFullTime(row.time)}>
        {formatTime(row.time)}
      </span>
    ),
  },
  {
    key: 'severity',
    header: '级别',
    width: '120px',
    render: (row) => {
      const meta = eventSeverityMeta(row.severity);
      return <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>;
    },
  },
  {
    key: 'source',
    header: '来源',
    width: '140px',
    render: (row) => row.source,
  },
  {
    key: 'description',
    header: '内容',
    width: 'minmax(0, 1fr)',
    render: (row) => row.description,
  },
];

const AMT_AUDIT_COLUMNS: TableColumn<AmtAuditRecord>[] = [
  {
    key: 'time',
    header: '时间',
    width: '130px',
    render: (row) => (
      <span className={styles.mono} title={formatFullTime(row.time)}>
        {formatTime(row.time)}
      </span>
    ),
  },
  {
    key: 'initiator',
    header: '操作者',
    width: '110px',
    render: (row) => row.initiator || '—',
  },
  {
    key: 'event',
    header: '事件',
    width: '160px',
    render: (row) => row.event,
  },
  {
    key: 'detail',
    header: '详情',
    width: 'minmax(0, 1fr)',
    render: (row) => row.detail || '—',
  },
  {
    key: 'address',
    header: '来源地址',
    width: '130px',
    render: (row) => <span className={styles.mono}>{row.address ?? '—'}</span>,
  },
];

function DeviceLogsContent({ detail }: { detail: DeviceDetail }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = parseLogTab(searchParams.get('tab'));
  const page = parsePage(searchParams.get('page'));

  const { data, isPending, isFetching, error, refetch } = useQuery<DeviceLogPage>({
    queryKey: [tab === 'events' ? 'device-amt-events' : 'device-amt-audit', detail.id, page, PAGE_SIZE],
    queryFn: async ({ signal }) => {
      const query = { page, pageSize: PAGE_SIZE, signal };
      return tab === 'events'
        ? { tab, records: await getApi().listAmtEvents(detail.id, query) }
        : { tab, records: await getApi().listAmtAudit(detail.id, query) };
    },
  });

  const tabItems: SegTabItem[] = [
    {
      key: 'events',
      label: '事件日志',
      to: '?tab=events&page=1',
      active: tab === 'events',
    },
    {
      key: 'amt-audit',
      label: 'AMT 审计日志',
      to: '?tab=amt-audit&page=1',
      active: tab === 'amt-audit',
    },
  ];

  const handlePageChange = (nextPage: number) => {
    setSearchParams({ tab, page: String(nextPage) });
  };

  let body: ReactNode;
  if (isPending) {
    body = (
      <Panel>
        <Skeleton lines={6} />
      </Panel>
    );
  } else if (error) {
    body = (
      <Panel>
        <ErrorState message={resolveErrorMessage(error)} onRetry={() => void refetch()} />
      </Panel>
    );
  } else if (!data || data.records.items.length === 0) {
    body = (
      <Panel>
        <EmptyState message="暂无日志" />
      </Panel>
    );
  } else {
    body = (
      <>
        {data.tab === 'events' ? (
          <Table
            ariaLabel="事件日志"
            minWidth={760}
            columns={EVENT_COLUMNS}
            rows={data.records.items}
            rowKey={(row, index) => `${row.time}-${row.source}-${index}`}
          />
        ) : (
          <Table
            ariaLabel="AMT 审计日志"
            minWidth={860}
            columns={AMT_AUDIT_COLUMNS}
            rows={data.records.items}
            rowKey={(row, index) => `${row.time}-${row.event}-${index}`}
          />
        )}
        <Pager
          page={page}
          pageSize={PAGE_SIZE}
          total={data.records.total}
          onPageChange={handlePageChange}
        />
      </>
    );
  }

  return (
    <div className={styles.page}>
      <div className={styles.toolbar}>
        <SegTabs ariaLabel="日志种类" items={tabItems} />
        <Button
          variant="secondary"
          icon="refresh"
          loading={isFetching}
          onClick={() => void refetch()}
        >
          刷新
        </Button>
      </div>

      <p className={styles.hint}>
        以下为 AMT 固件自身记录的日志；跳板机审计记录请前往左侧「操作记录」查看。
      </p>

      {body}
    </div>
  );
}

/** 设备 AMT 日志页面（事件日志与 AMT 审计日志） */
export function DeviceLogsPage() {
  return (
    <DevicePageShell activeTab="logs">
      {(detail) => <DeviceLogsContent detail={detail} />}
    </DevicePageShell>
  );
}
