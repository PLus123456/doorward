import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import type { ActiveSession, AuditRecord, Page, User } from '@contract';
import { getApi } from '../../api';
import { isApiError } from '../../api/client';
import { formatDuration, formatFullTime, formatTime } from '../../lib/format';
import { sessionKindLabel } from '../../lib/words';
import { DEVICES_QUERY_KEY, sortDevicesByName, useDevices } from '../../shell/devices';
import { useSession } from '../../shell/session';
import {
  Button,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  KVList,
  PageHead,
  Pager,
  Panel,
  Skeleton,
  StatusBadge,
  Table,
  useToast,
} from '../../ui';
import type { KVItem, TableColumn } from '../../ui';
import styles from './AuditPage.module.css';

const PAGE_SIZE = 15;

type TimeRange = 'today' | '7d' | '30d' | 'all';

const TYPE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '', label: '全部' },
  { value: 'login.ok,login.fail,login.locked,logout', label: '登录' },
  { value: 'session.start,session.end', label: '连接' },
  { value: 'power', label: '电源' },
  { value: 'device.create,device.update,device.delete,advanced.op', label: '设备变更' },
  {
    value: 'user.create,user.update,user.delete,account.password,account.totp,settings.update',
    label: '用户与设置',
  },
  { value: 'denied', label: '被拒绝' },
];

const VALID_TYPES = new Set(TYPE_OPTIONS.map((item) => item.value));

const TIME_OPTIONS: ReadonlyArray<{ value: TimeRange; label: string }> = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: 'all', label: '全部' },
];

function parsePage(raw: string | null): number {
  if (!raw || !/^\d+$/.test(raw)) return 1;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

function parseRange(raw: string | null): TimeRange {
  if (raw === 'today' || raw === '7d' || raw === '30d' || raw === 'all') {
    return raw;
  }
  return 'all';
}

function parseType(raw: string | null): string {
  if (raw && VALID_TYPES.has(raw)) {
    return raw;
  }
  return '';
}

/** 按本地当天 00:00:00 计算筛选起始时间，保证同一天内多次渲染 queryKey 稳定 */
function computeSinceIso(range: TimeRange): string | undefined {
  if (range === 'all') return undefined;
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  if (range === '7d') {
    start.setDate(start.getDate() - 7);
  } else if (range === '30d') {
    start.setDate(start.getDate() - 30);
  }
  return start.toISOString();
}

function resolveErrorMessage(error: unknown, fallback: string): string {
  if (isApiError(error)) {
    return error.message;
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

function formatDetailValue(val: unknown): ReactNode {
  if (val !== null && typeof val === 'object') {
    return <pre className={styles.jsonPre}>{JSON.stringify(val, null, 2)}</pre>;
  }
  return String(val);
}

const AUDIT_COLUMNS: TableColumn<AuditRecord>[] = [
  {
    key: 'time',
    header: '时间',
    width: '110px',
    render: (row) => (
      <span className={styles.mono} title={formatFullTime(row.time)}>
        {formatTime(row.time)}
      </span>
    ),
  },
  {
    key: 'user',
    header: '操作者',
    width: '70px',
    render: (row) => row.user ?? '—',
  },
  {
    key: 'summary',
    header: '操作内容',
    width: 'minmax(0, 1fr)',
    render: (row) => row.summary,
  },
  {
    key: 'device',
    header: '设备',
    width: '130px',
    render: (row) => row.deviceName ?? '—',
  },
  {
    key: 'ip',
    header: '来源地址',
    width: '120px',
    render: (row) => <span className={styles.mono}>{row.ip}</span>,
  },
  {
    key: 'ok',
    header: '结果',
    width: '80px',
    render: (row) =>
      row.ok ? (
        <StatusBadge tone="idle">成功</StatusBadge>
      ) : (
        <StatusBadge tone="red">失败</StatusBadge>
      ),
  },
];

/** 操作记录页面（实时连接 + 筛选 + 历史表格 + 详情弹窗） */
export function AuditPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [selectedRecord, setSelectedRecord] = useState<AuditRecord | null>(null);
  const [killingId, setKillingId] = useState<string | null>(null);

  const queryClient = useQueryClient();
  const toast = useToast();
  const { data: session } = useSession();
  const isAdmin = session?.user.role === 'admin';
  const currentUsername = session?.user.username ?? '';

  const userParam = isAdmin ? (searchParams.get('user') ?? '') : '';
  const deviceIdParam = searchParams.get('deviceId') ?? '';
  const typeParam = parseType(searchParams.get('type'));
  const rangeParam = parseRange(searchParams.get('range'));
  const page = parsePage(searchParams.get('page'));

  const sinceIso = computeSinceIso(rangeParam);

  const activeSessionsQuery = useQuery<ActiveSession[]>({
    queryKey: ['active-sessions'],
    queryFn: () => getApi().listActiveSessions(),
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
  });

  const usersQuery = useQuery<User[]>({
    queryKey: ['users'],
    queryFn: () => getApi().listUsers(),
    enabled: isAdmin,
  });

  const devicesQuery = useDevices();
  const sortedDevices = useMemo(
    () => sortDevicesByName(devicesQuery.data ?? []),
    [devicesQuery.data],
  );

  const auditQuery = useQuery<Page<AuditRecord>>({
    queryKey: [
      'audit',
      {
        page,
        pageSize: PAGE_SIZE,
        user: userParam || undefined,
        deviceId: deviceIdParam || undefined,
        type: typeParam || undefined,
        range: rangeParam,
      },
    ],
    queryFn: () =>
      getApi().listAudit({
        page,
        pageSize: PAGE_SIZE,
        user: userParam || undefined,
        deviceId: deviceIdParam || undefined,
        type: typeParam || undefined,
        since: sinceIso,
      }),
  });

  const killMutation = useMutation({
    mutationFn: (id: string) => getApi().killActiveSession(id),
    onMutate: (id) => {
      setKillingId(id);
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['active-sessions'] }),
        queryClient.invalidateQueries({ queryKey: DEVICES_QUERY_KEY }),
      ]);
      toast.show({ message: '已断开连接', tone: 'success' });
    },
    onError: (err) => {
      toast.show({
        message: resolveErrorMessage(err, '断开连接失败，请稍后重试'),
        tone: 'error',
      });
    },
    onSettled: () => {
      setKillingId(null);
    },
  });

  const updateFilter = (key: 'user' | 'deviceId' | 'type' | 'range', value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value === '') {
      next.delete(key);
    } else {
      next.set(key, value);
    }
    next.set('page', '1');
    setSearchParams(next);
  };

  const handlePageChange = (nextPage: number) => {
    const next = new URLSearchParams(searchParams);
    next.set('page', String(nextPage));
    setSearchParams(next);
  };

  const exportUrl = isAdmin
    ? getApi().auditExportUrl({
        user: userParam || undefined,
        deviceId: deviceIdParam || undefined,
        type: typeParam || undefined,
        since: sinceIso,
      })
    : undefined;

  let sessionsContent: ReactNode;
  if (activeSessionsQuery.isPending) {
    sessionsContent = <Skeleton lines={2} />;
  } else if (activeSessionsQuery.error && !activeSessionsQuery.data) {
    sessionsContent = (
      <ErrorState
        message={resolveErrorMessage(activeSessionsQuery.error, '无法获取活动连接，请稍后重试')}
        onRetry={() => void activeSessionsQuery.refetch()}
      />
    );
  } else if (!activeSessionsQuery.data || activeSessionsQuery.data.length === 0) {
    sessionsContent = <EmptyState message="当前无活动连接" />;
  } else {
    sessionsContent = (
      <div className={styles.sessionsScroll}>
        <div className={styles.sessionsList}>
          {activeSessionsQuery.data.map((s) => {
            const canKill = isAdmin || s.user === currentUsername;
            return (
              <div key={s.id} className={styles.sessionRow}>
                <span className={styles.sessionUser}>{s.user}</span>
                <span className={styles.sessionDevice}>{s.deviceName}</span>
                <span className={styles.sessionKind}>
                  <span className={styles.sessionDot} aria-hidden="true" />
                  {sessionKindLabel(s.kind)}
                </span>
                <span className={styles.mono}>
                  {s.ip
                    ? `已连 ${formatDuration(Date.now() - Date.parse(s.since))} · ${s.ip}`
                    : `已连 ${formatDuration(Date.now() - Date.parse(s.since))}`}
                </span>
                {canKill ? (
                  <Button
                    variant="danger-quiet"
                    className={styles.sessionKill}
                    loading={killingId === s.id}
                    disabled={killingId !== null && killingId !== s.id}
                    onClick={() => killMutation.mutate(s.id)}
                  >
                    断开
                  </Button>
                ) : (
                  <span />
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  let tableContent: ReactNode;
  if (auditQuery.isPending) {
    tableContent = (
      <Panel>
        <Skeleton lines={6} />
      </Panel>
    );
  } else if (auditQuery.error) {
    tableContent = (
      <Panel>
        <ErrorState
          message={resolveErrorMessage(auditQuery.error, '无法获取操作记录，请稍后重试')}
          onRetry={() => void auditQuery.refetch()}
        />
      </Panel>
    );
  } else if (!auditQuery.data || auditQuery.data.items.length === 0) {
    tableContent = (
      <Panel>
        <EmptyState message="暂无操作记录" />
      </Panel>
    );
  } else {
    tableContent = (
      <>
        <Table
          ariaLabel="操作记录"
          minWidth={960}
          columns={AUDIT_COLUMNS}
          rows={auditQuery.data.items}
          rowKey={(row) => row.id}
          onRowClick={(row) => setSelectedRecord(row)}
        />
        <Pager
          page={page}
          pageSize={PAGE_SIZE}
          total={auditQuery.data.total}
          onPageChange={handlePageChange}
        />
      </>
    );
  }

  const detailItems: KVItem[] = useMemo(() => {
    if (!selectedRecord) return [];
    return Object.entries(selectedRecord.details).map(([key, val]) => ({
      key,
      label: key,
      value: formatDetailValue(val),
    }));
  }, [selectedRecord]);

  return (
    <div className={styles.page}>
      <PageHead
        title="操作记录"
        description="记录所有操作行为，仅追加不可篡改"
        action={
          isAdmin && exportUrl ? (
            <Button variant="secondary" icon="download" href={exportUrl} download>
              导出 CSV
            </Button>
          ) : undefined
        }
      />

      <Panel title="正在进行的连接">{sessionsContent}</Panel>

      <div className={styles.filters}>
        {isAdmin ? (
          <Field
            as="select"
            label="用户"
            className={styles.filterField}
            value={userParam}
            hint={usersQuery.isError ? '列表加载失败' : undefined}
            onChange={(e) => updateFilter('user', e.target.value)}
          >
            <option value="">全部</option>
            {(usersQuery.data ?? []).map((u) => (
              <option key={u.id} value={u.username}>
                {u.username}
              </option>
            ))}
          </Field>
        ) : null}

        <Field
          as="select"
          label="设备"
          className={styles.filterField}
          value={deviceIdParam}
          hint={devicesQuery.isError ? '列表加载失败' : undefined}
          onChange={(e) => updateFilter('deviceId', e.target.value)}
        >
          <option value="">全部</option>
          {sortedDevices.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </Field>

        <Field
          as="select"
          label="类型"
          className={styles.filterField}
          value={typeParam}
          onChange={(e) => updateFilter('type', e.target.value)}
        >
          {TYPE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </Field>

        <Field
          as="select"
          label="时间"
          className={styles.filterField}
          value={rangeParam}
          onChange={(e) => updateFilter('range', e.target.value)}
        >
          {TIME_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </Field>
      </div>

      {tableContent}

      <Dialog
        open={selectedRecord !== null}
        onClose={() => setSelectedRecord(null)}
        title="操作详情"
        maxWidth={520}
        footer={
          <Button variant="secondary" onClick={() => setSelectedRecord(null)}>
            关闭
          </Button>
        }
      >
        {detailItems.length === 0 ? (
          <EmptyState message="无更多详情" />
        ) : (
          <KVList columns={1} items={detailItems} />
        )}
      </Dialog>
    </div>
  );
}
