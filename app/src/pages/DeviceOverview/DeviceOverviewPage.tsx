import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type { AuditRecord, DeviceDetail, Page } from '@contract';
import { getApi } from '../../api';
import { isApiError } from '../../api/client';
import { formatAgo, formatDuration, formatFullTime, formatTime } from '../../lib/format';
import {
  controlModeLabel,
  consentLabel,
  deviceStatus,
  sessionKindLabel,
} from '../../lib/words';
import type { StatusTone } from '../../lib/words';
import { DeviceFormDialog } from '../../shell/DeviceFormDialog';
import { DevicePageShell } from '../../shell/DevicePageShell';
import { DEVICES_QUERY_KEY, deviceDetailQueryKey } from '../../shell/devices';
import { PowerConfirmDialog } from '../../shell/PowerConfirmDialog';
import { hasRole, useSession } from '../../shell/session';
import {
  Button,
  EmptyState,
  ErrorState,
  KVList,
  Panel,
  Skeleton,
  useToast,
} from '../../ui';
import type { KVItem } from '../../ui';
import { DeleteDeviceDialog } from './DeleteDeviceDialog';
import styles from './DeviceOverviewPage.module.css';

const STATUS_DOT_CLASS: Record<StatusTone, string> = {
  green: styles.dotGreen,
  orange: styles.dotOrange,
  red: styles.dotRed,
  idle: styles.dotIdle,
  accent: styles.dotAccent,
};

const RECENT_AUDIT_PAGE_SIZE = 5;

function DeviceOverviewContent({ detail }: { detail: DeviceDetail }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const { data: session } = useSession();

  const [powerOnOpen, setPowerOnOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [refreshingOverview, setRefreshingOverview] = useState(false);
  const pageReads = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    pageReads.current = controller;
    return () => {
      pageReads.current = null;
      controller.abort();
    };
  }, []);

  const auditQuery = useQuery<Page<AuditRecord>>({
    queryKey: ['audit', 'recent', detail.id],
    queryFn: () =>
      getApi().listAudit({
        deviceId: detail.id,
        page: 1,
        pageSize: RECENT_AUDIT_PAGE_SIZE,
      }),
    refetchInterval: 5_000,
    refetchIntervalInBackground: false,
  });

  const role = session?.user.role;
  const isOperator = role ? hasRole(role, 'operator') : false;
  const isAdmin = role === 'admin';

  const status = deviceStatus(detail);
  const checkedAtAgo = detail.power.checkedAt ? formatAgo(detail.power.checkedAt) : null;
  const firstSession = detail.activeSessions[0] ?? null;

  const canShowQuickActions = isOperator && detail.reachable !== false;
  const canPowerOn = detail.availablePowerActions.includes('on');
  const powerState = detail.power.state;
  const isOnOrUnknown = powerState === 'on' || powerState === 'unknown';
  const isOffOrSleep =
    powerState === 'off' || powerState === 'sleep' || powerState === 'hibernate';

  const deviceBasePath = `/devices/${encodeURIComponent(detail.id)}`;

  async function handleTestConnection() {
    const signal = pageReads.current?.signal;
    if (!signal || testing) return;
    setTesting(true);
    try {
      const res = await getApi().testDevice(detail.id, { signal });
      if (signal.aborted) return;
      toast.show({
        message: res.message,
        tone: res.ok ? 'success' : 'error',
      });
    } catch (err) {
      if (signal.aborted) return;
      const message = isApiError(err)
        ? err.message
        : err instanceof Error && err.message
          ? err.message
          : '连接测试失败，请稍后重试';
      toast.show({ message, tone: 'error' });
    } finally {
      if (!signal.aborted) setTesting(false);
    }
  }

  async function handleRefreshOverview() {
    const signal = pageReads.current?.signal;
    if (!signal || refreshingOverview) return;
    setRefreshingOverview(true);
    try {
      const fresh = await getApi().getDevice(detail.id, { fresh: true, signal });
      if (signal.aborted) return;
      queryClient.setQueryData(deviceDetailQueryKey(detail.id), fresh);
      void queryClient.invalidateQueries({ queryKey: DEVICES_QUERY_KEY });
    } catch (err) {
      if (signal.aborted) return;
      const message = isApiError(err)
        ? err.message
        : err instanceof Error && err.message
          ? err.message
          : '重新获取失败，请稍后重试';
      toast.show({ message, tone: 'error' });
    } finally {
      if (!signal.aborted) setRefreshingOverview(false);
    }
  }

  // 构建「这台机器」键值对列表：固定基础 5 项 + 可选的设备详情项
  const kvItems: KVItem[] = [
    { key: 'name', label: '名称', value: detail.name },
    { key: 'note', label: '备注', value: detail.note ? detail.note : '—' },
    {
      key: 'addr',
      label: 'AMT 地址',
      value: `${detail.host}:${detail.port}`,
      mono: true,
    },
    {
      key: 'amtVersion',
      label: 'AMT 版本',
      value: detail.amtVersion ?? '—',
      mono: true,
    },
    {
      key: 'tls',
      label: '设备连接加密',
      value: detail.tls ? '已加密' : '未加密',
      tone: detail.tls ? 'default' : 'orange',
    },
  ];

  if (detail.overview !== null) {
    const ov = detail.overview;
    kvItems.push(
      { key: 'model', label: '型号', value: ov.model ?? '—' },
      { key: 'hostname', label: '主机名', value: ov.hostname ?? '—' },
      {
        key: 'controlMode',
        label: '控制模式',
        value: controlModeLabel(ov.controlMode),
      },
      {
        key: 'consent',
        label: '远程桌面需现场确认',
        value: consentLabel(ov.consent),
      },
      {
        key: 'features',
        label: '功能',
        value: `远程桌面 ${ov.features.desktop ? '开' : '关'} · 串口终端 ${ov.features.terminal ? '开' : '关'} · 镜像 ${ov.features.media ? '开' : '关'}`,
      },
    );

    ov.network.forEach((nic, index) => {
      kvItems.push({
        key: `nic-${index}-${nic.mac}`,
        label: ov.network.length === 1 ? '网卡' : `网卡 ${index + 1}`,
        value: (
          <>
            {`${nic.kind === 'wired' ? '有线' : '无线'} · `}
            <span className={styles.mono}>{nic.mac}</span>
            {' · '}
            {nic.ip ? <span className={styles.mono}>{nic.ip}</span> : '无 IP'}
            {nic.dhcp !== null ? ` · ${nic.dhcp ? 'DHCP' : '固定'}` : ''}
            {nic.linkUp !== null ? ` · ${nic.linkUp ? '已连接' : '未连接'}` : ''}
          </>
        ),
      });
    });
  }

  function renderAuditContent() {
    if (auditQuery.isPending) {
      return <Skeleton lines={4} />;
    }

    if (auditQuery.error && !auditQuery.data) {
      const message = isApiError(auditQuery.error)
        ? auditQuery.error.message
        : auditQuery.error instanceof Error && auditQuery.error.message
          ? auditQuery.error.message
          : '无法获取操作记录，请稍后重试';
      return <ErrorState message={message} onRetry={() => void auditQuery.refetch()} />;
    }

    const items = auditQuery.data?.items ?? [];
    if (items.length === 0) {
      return <EmptyState message="暂无操作记录" />;
    }

    return (
      <ul className={styles.auditList}>
        {items.map((item) => (
          <li key={item.id} className={styles.auditItem}>
            <span className={styles.auditTime} title={formatFullTime(item.time)}>
              {formatTime(item.time)}
            </span>
            <span className={styles.auditSummary}>{item.summary}</span>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className={styles.page}>
      <div className={styles.topRow}>
        <Panel title="运行状态" className={styles.statusPanel}>
          <div className={styles.statusRow}>
            <span className={styles.statusMain}>
              <span
                className={`${styles.statusDot} ${STATUS_DOT_CLASS[status.tone]}`}
                aria-hidden="true"
              />
              <span className={styles.statusLabel}>{status.label}</span>
            </span>
            {detail.power.checkedAt && checkedAtAgo !== null ? (
              <span
                className={styles.checkedAt}
                title={formatFullTime(detail.power.checkedAt)}
              >
                {`${checkedAtAgo}${checkedAtAgo.endsWith('前') ? '' : ' '}更新`}
              </span>
            ) : (
              <span className={styles.checkedAt}>尚未检测</span>
            )}
          </div>

          {firstSession ? (
            <p className={styles.usage}>
              <span className={styles.usageDot} aria-hidden="true" />
              <span>
                {`${firstSession.user} 正在用${sessionKindLabel(firstSession.kind)}，已连 ${formatDuration(Date.now() - Date.parse(firstSession.since))}`}
                {detail.activeSessions.length > 1
                  ? ` 等 ${detail.activeSessions.length} 条`
                  : ''}
              </span>
            </p>
          ) : (
            <p className={styles.usageIdle}>当前无人使用</p>
          )}

          {canShowQuickActions && (isOnOrUnknown || isOffOrSleep) ? (
            <div className={styles.quickActions}>
              {isOnOrUnknown ? (
                <>
                  <Button
                    variant="primary"
                    icon="monitor"
                    to={`${deviceBasePath}/desktop`}
                  >
                    远程桌面
                  </Button>
                  <Button
                    variant="secondary"
                    icon="terminal"
                    to={`${deviceBasePath}/terminal`}
                  >
                    串口终端
                  </Button>
                </>
              ) : (
                <>
                  {canPowerOn ? (
                    <Button
                      variant="primary"
                      icon="power"
                      onClick={() => setPowerOnOpen(true)}
                    >
                      开机
                    </Button>
                  ) : null}
                  <Button
                    variant="secondary"
                    icon="monitor"
                    to={`${deviceBasePath}/desktop`}
                  >
                    远程桌面
                  </Button>
                </>
              )}
            </div>
          ) : null}

          <div className={styles.statusFooter}>
            {detail.lastConnectedAt ? (
              <span
                className={styles.lastConnected}
                title={formatFullTime(detail.lastConnectedAt)}
              >
                {`上次连接 ${formatTime(detail.lastConnectedAt)}`}
              </span>
            ) : (
              <span className={styles.lastConnected}>尚未连接过</span>
            )}
          </div>
        </Panel>

        <Panel
          title="最近操作"
          className={styles.auditPanel}
          action={
            <Link
              className={styles.allAuditLink}
              to={`/audit?deviceId=${encodeURIComponent(detail.id)}`}
            >
              全部记录
            </Link>
          }
        >
          {renderAuditContent()}
        </Panel>
      </div>

      <Panel
        title="设备信息"
        action={
          isAdmin ? (
            <div className={styles.machineActions}>
              <Button variant="secondary" onClick={() => setEditOpen(true)}>
                编辑设备
              </Button>
              <Button
                variant="secondary"
                loading={testing}
                onClick={() => void handleTestConnection()}
              >
                测试连接
              </Button>
              <Button variant="danger-quiet" onClick={() => setDeleteOpen(true)}>
                删除设备
              </Button>
            </div>
          ) : undefined
        }
      >
        <KVList columns={2} items={kvItems} />

        {detail.overview === null ? (
          <div className={styles.overviewError}>
            <p className={styles.overviewErrorText}>
              {detail.overviewError || '未能获取设备详细信息'}
            </p>
            <Button
              variant="secondary"
              icon="refresh"
              loading={refreshingOverview}
              onClick={() => void handleRefreshOverview()}
            >
              重新获取
            </Button>
          </div>
        ) : null}
      </Panel>

      {isOperator ? (
        <PowerConfirmDialog
          open={powerOnOpen}
          onClose={() => setPowerOnOpen(false)}
          device={detail}
          action="on"
        />
      ) : null}

      {isAdmin ? (
        <>
          <DeviceFormDialog
            open={editOpen}
            onClose={() => setEditOpen(false)}
            device={detail}
          />
          <DeleteDeviceDialog
            open={deleteOpen}
            onClose={() => setDeleteOpen(false)}
            device={detail}
          />
        </>
      ) : null}
    </div>
  );
}

/** 设备概览页 */
export function DeviceOverviewPage() {
  return (
    <DevicePageShell activeTab="overview" refetchInterval={5_000}>
      {(detail) => <DeviceOverviewContent key={detail.id} detail={detail} />}
    </DevicePageShell>
  );
}
