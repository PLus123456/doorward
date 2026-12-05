import { useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { LoginSession } from '@contract';
import { getApi } from '../../api';
import { isApiError } from '../../api/client';
import { formatAgo, formatFullTime, formatTime } from '../../lib/format';
import { useSession } from '../../shell/session';
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Panel,
  Skeleton,
  StatusBadge,
  useToast,
} from '../../ui';
import { SettingsLayout } from './SettingsLayout';
import { DisableTotpDialog, EnableTotpDialog } from './TotpDialogs';
import styles from './AccountSettingsPage.module.css';

const MY_SESSIONS_QUERY_KEY = ['my-sessions'] as const;

function truncateUserAgent(ua: string): string {
  if (!ua) return '—';
  const chars = Array.from(ua);
  return chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : ua;
}

function resolveErrorMessage(err: unknown, fallback: string): string {
  if (isApiError(err)) {
    return err.message;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return fallback;
}

/** 设置 · 我的账户页：改密码、两步验证与登录中的设备 */
export function AccountSettingsPage() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const sessionQuery = useSession();

  // 改密码表单状态
  const [currentPassword, setCurrentPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [confirmError, setConfirmError] = useState<string | undefined>(undefined);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSubmitting, setPasswordSubmitting] = useState(false);

  // 两步验证弹窗开关
  const [enableDialogOpen, setEnableDialogOpen] = useState(false);
  const [disableDialogOpen, setDisableDialogOpen] = useState(false);

  // 正在退出的会话 id
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const sessionsQuery = useQuery<LoginSession[]>({
    queryKey: MY_SESSIONS_QUERY_KEY,
    queryFn: () => getApi().listMySessions(),
  });

  const session = sessionQuery.data;
  const totpEnabled = Boolean(session?.user.totpEnabled);

  async function handlePasswordSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (passwordSubmitting) return;

    if (nextPassword !== confirmPassword) {
      setConfirmError('两次输入的新密码不一致。');
      return;
    }

    setConfirmError(undefined);
    setPasswordError(null);
    setPasswordSubmitting(true);

    try {
      await getApi().changePassword({
        current: currentPassword,
        next: nextPassword,
      });
      setCurrentPassword('');
      setNextPassword('');
      setConfirmPassword('');
      setConfirmError(undefined);
      setPasswordError(null);
      setPasswordSubmitting(false);
      void queryClient.invalidateQueries({ queryKey: MY_SESSIONS_QUERY_KEY });
      toast.show({
        message: '密码改了。其他地方的登录都已退出。',
        tone: 'success',
      });
    } catch (err) {
      setPasswordSubmitting(false);
      setPasswordError(resolveErrorMessage(err, '改密码失败，请再试一次。'));
    }
  }

  async function handleRevokeSession(id: string) {
    if (revokingId !== null) return;

    setRevokingId(id);
    try {
      await getApi().revokeMySession(id);
      await queryClient.invalidateQueries({ queryKey: MY_SESSIONS_QUERY_KEY });
    } catch (err) {
      toast.show({
        message: resolveErrorMessage(err, '退出设备失败，请再试一次。'),
        tone: 'error',
      });
    } finally {
      setRevokingId(null);
    }
  }

  const sessionHint = session ? (
    <span className={styles.sessionMeta} title={formatFullTime(session.expiresAt)}>
      {`${Math.round(session.idleTimeoutSec / 60)} 分钟不操作自动退出 · 这次登录 ${formatTime(session.expiresAt)} 到期`}
    </span>
  ) : undefined;

  function renderSessionsContent() {
    if (sessionsQuery.isPending) {
      return <Skeleton lines={3} />;
    }

    if (sessionsQuery.error) {
      return (
        <ErrorState
          message={resolveErrorMessage(sessionsQuery.error, '登录中的设备读不到，请再试一次。')}
          onRetry={() => void sessionsQuery.refetch()}
        />
      );
    }

    const list = sessionsQuery.data ?? [];
    if (list.length === 0) {
      return <EmptyState message="没有登录中的设备。" />;
    }

    return (
      <div className={styles.sessionList}>
        {list.map((item) => (
          <div key={item.id} className={styles.sessionRow}>
            <span className={styles.sessionIp}>{item.ip || '—'}</span>
            <span className={styles.sessionUa} title={item.userAgent || undefined}>
              {truncateUserAgent(item.userAgent)}
            </span>
            <span className={styles.sessionTime} title={formatFullTime(item.lastSeenAt)}>
              {formatAgo(item.lastSeenAt)}
            </span>
            <div className={styles.sessionAction}>
              {item.current ? (
                <StatusBadge tone="accent">这一个</StatusBadge>
              ) : (
                <Button
                  variant="secondary"
                  loading={revokingId === item.id}
                  disabled={revokingId !== null && revokingId !== item.id}
                  onClick={() => void handleRevokeSession(item.id)}
                >
                  退出
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <SettingsLayout activeTab="account">
      <Panel title="密码">
        <form className={styles.passwordForm} onSubmit={handlePasswordSubmit} noValidate>
          <div className={styles.passwordGrid}>
            <Field
              label="当前密码"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => {
                setCurrentPassword(e.target.value);
                setPasswordError(null);
              }}
              disabled={passwordSubmitting}
            />

            <Field
              label="新密码"
              type="password"
              autoComplete="new-password"
              hint="至少 10 位，不能和用户名一样。"
              value={nextPassword}
              onChange={(e) => {
                const value = e.target.value;
                setNextPassword(value);
                setPasswordError(null);
                if (confirmError && value === confirmPassword) {
                  setConfirmError(undefined);
                }
              }}
              disabled={passwordSubmitting}
            />

            <Field
              label="再输一次"
              type="password"
              autoComplete="new-password"
              error={confirmError}
              value={confirmPassword}
              onChange={(e) => {
                const value = e.target.value;
                setConfirmPassword(value);
                setPasswordError(null);
                if (confirmError && value === nextPassword) {
                  setConfirmError(undefined);
                }
              }}
              disabled={passwordSubmitting}
            />
          </div>

          {passwordError ? (
            <div role="alert" className={styles.alert}>
              {passwordError}
            </div>
          ) : null}

          <div className={styles.formActions}>
            <Button variant="secondary" type="submit" loading={passwordSubmitting}>
              改密码
            </Button>
          </div>
        </form>
      </Panel>

      <Panel title="两步验证">
        {sessionQuery.isPending ? (
          <Skeleton lines={1} />
        ) : (
          <div className={styles.totpRow}>
            <div className={styles.totpInfo}>
              <StatusBadge tone={totpEnabled ? 'green' : 'orange'}>
                {totpEnabled ? '已开' : '没开'}
              </StatusBadge>
              <span className={styles.totpDesc}>
                登录时除了密码，还要验证器里的六位数字。
              </span>
            </div>
            {totpEnabled ? (
              <Button variant="secondary" onClick={() => setDisableDialogOpen(true)}>
                关闭
              </Button>
            ) : (
              <Button variant="secondary" onClick={() => setEnableDialogOpen(true)}>
                开启
              </Button>
            )}
          </div>
        )}
      </Panel>

      <Panel title="登录中的设备" action={sessionHint}>
        {renderSessionsContent()}
      </Panel>

      <EnableTotpDialog
        open={enableDialogOpen}
        onClose={() => setEnableDialogOpen(false)}
      />

      <DisableTotpDialog
        open={disableDialogOpen}
        onClose={() => setDisableDialogOpen(false)}
      />
    </SettingsLayout>
  );
}
