import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Navigate, useNavigate } from 'react-router-dom';
import { getApi } from '../../api';
import { isApiError } from '../../api/client';
import { useLogout } from '../../shell/LogoutBoundary';
import {
  SESSION_QUERY_KEY,
  isUnauthenticatedError,
  useSession,
} from '../../shell/session';
import { Button, CopyText, ErrorState, Field, Icon, Skeleton } from '../../ui';
import { useTotpSetup } from './useTotpSetup';
import styles from './SetupPage.module.css';

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 回退到临时 textarea 复制
    }
  }

  if (typeof document.execCommand !== 'function') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return copied;
}

/** 首次设置页：按需引导修改临时密码与开启两步验证 */
export function SetupPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const sessionQuery = useSession();
  const logout = useLogout();

  // 记录初始是否同时需要两步，防止第一步完成后步骤条突然消失
  const [sawBothSteps, setSawBothSteps] = useState(false);

  // 改密码状态
  const [currentPassword, setCurrentPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [confirmError, setConfirmError] = useState<string | undefined>(undefined);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSubmitting, setPasswordSubmitting] = useState(false);

  // 开两步验证状态
  const [totpCode, setTotpCode] = useState('');
  const [totpError, setTotpError] = useState<string | null>(null);
  const [totpSubmitting, setTotpSubmitting] = useState(false);
  const totpSubmittingRef = useRef(false);

  // 恢复码确认阶段状态
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const session = sessionQuery.data;
  const user = session?.user;
  const hasTwoSteps = sawBothSteps || Boolean(user?.mustChangePassword && user?.mustEnrollTotp);

  useEffect(() => {
    if (user?.mustChangePassword && user?.mustEnrollTotp) {
      setSawBothSteps(true);
    }
  }, [user?.mustChangePassword, user?.mustEnrollTotp]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const shouldLoadTotpSetup =
    Boolean(user) &&
    !user?.mustChangePassword &&
    Boolean(user?.mustEnrollTotp) &&
    recoveryCodes === null;

  const totpSetup = useTotpSetup(shouldLoadTotpSetup);

  if (sessionQuery.isPending) {
    return (
      <div className={styles.page}>
        <div className={styles.container}>
          <header className={styles.topBar}>
            <div className={styles.brand}>
              <span className={styles.brandIcon}>
                <Icon name="gate" />
              </span>
              <span className={styles.brandName}>Doorward</span>
            </div>
          </header>
          <div className={styles.card} aria-busy="true">
            <Skeleton width="45%" height={24} />
            <Skeleton lines={3} />
          </div>
        </div>
      </div>
    );
  }

  if (sessionQuery.error) {
    if (isUnauthenticatedError(sessionQuery.error)) {
      return <Navigate to="/login" replace />;
    }
    const message = isApiError(sessionQuery.error)
      ? sessionQuery.error.message
      : '无法获取登录状态，请重试';
    return (
      <div className={styles.page}>
        <div className={styles.container}>
          <div className={styles.card}>
            <ErrorState message={message} onRetry={() => void sessionQuery.refetch()} />
          </div>
        </div>
      </div>
    );
  }

  if (!session || !user) {
    return <Navigate to="/login" replace />;
  }

  if (!user.mustChangePassword && !user.mustEnrollTotp && recoveryCodes === null) {
    return <Navigate to="/devices" replace />;
  }

  const currentStep = user.mustChangePassword ? 1 : 2;

  async function handlePasswordSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (passwordSubmitting) return;

    if (nextPassword !== confirmPassword) {
      setConfirmError('两次输入的新密码不一致');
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
      const nextSession = await getApi().getSession();
      queryClient.setQueryData(SESSION_QUERY_KEY, nextSession);
      if (!nextSession.user.mustEnrollTotp) {
        void navigate('/devices', { replace: true });
      } else {
        setPasswordSubmitting(false);
      }
    } catch (err) {
      setPasswordSubmitting(false);
      if (isApiError(err)) {
        setPasswordError(err.message);
      } else {
        setPasswordError(
          err instanceof Error && err.message ? err.message : '修改密码失败，请重试',
        );
      }
    }
  }

  async function submitEnableTotp(digits: string) {
    if (totpSubmittingRef.current || digits.length !== 6 || !totpSetup.data) return;

    totpSubmittingRef.current = true;
    setTotpSubmitting(true);
    setTotpError(null);

    try {
      const res = await getApi().enableTotp({ code: digits });
      totpSetup.reset();
      totpSubmittingRef.current = false;
      setTotpSubmitting(false);
      setRecoveryCodes(res.recoveryCodes);
      setSavedConfirmed(false);
      setCopiedCodes(false);
    } catch (err) {
      totpSubmittingRef.current = false;
      setTotpSubmitting(false);
      if (isApiError(err)) {
        setTotpError(err.error === 'bad_code' ? '验证码错误' : err.message);
      } else {
        setTotpError(
          err instanceof Error && err.message ? err.message : '开启两步验证失败，请重试',
        );
      }
    }
  }

  function handleTotpCodeChange(e: ChangeEvent<HTMLInputElement>) {
    const digits = e.target.value.replace(/\D/g, '').slice(0, 6);
    setTotpCode(digits);
    setTotpError(null);
    if (digits.length === 6 && !totpSubmittingRef.current) {
      void submitEnableTotp(digits);
    }
  }

  function handleTotpSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void submitEnableTotp(totpCode);
  }

  function restartTotpSetup() {
    if (totpSubmittingRef.current) return;
    setTotpCode('');
    setTotpError(null);
    totpSetup.start();
  }

  async function handleCopyAllCodes() {
    if (!recoveryCodes) return;
    const ok = await copyTextToClipboard(recoveryCodes.join('\n'));
    if (!ok) return;

    setCopiedCodes(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedCodes(false);
      copyTimerRef.current = null;
    }, 2000);
  }

  async function handleFinish() {
    if (!savedConfirmed || finishing) return;

    setFinishing(true);
    setFinishError(null);
    try {
      const nextSession = await getApi().getSession();
      queryClient.setQueryData(SESSION_QUERY_KEY, nextSession);
      void navigate('/devices', { replace: true });
    } catch (err) {
      setFinishing(false);
      if (isUnauthenticatedError(err)) {
        void navigate('/login', { replace: true });
      } else if (isApiError(err)) {
        setFinishError(err.message);
      } else {
        setFinishError('刷新登录状态失败，请重试');
      }
    }
  }

  function renderTotpStep() {
    if (recoveryCodes !== null) {
      return (
        <div className={styles.card}>
          <h1 className={styles.title}>恢复码</h1>

          <div role="status" className={styles.warningBanner}>
            恢复码仅显示这一次，离开本页后无法再查看
          </div>

          <ul className={styles.codesGrid}>
            {recoveryCodes.map((item) => (
              <li key={item} className={styles.codeItem}>
                {item}
              </li>
            ))}
          </ul>

          <Button
            variant="secondary"
            fullWidth
            icon={copiedCodes ? 'check' : 'copy'}
            onClick={() => void handleCopyAllCodes()}
          >
            {copiedCodes ? '已复制' : '复制全部'}
          </Button>

          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              className={styles.checkboxInput}
              checked={savedConfirmed}
              onChange={(e) => setSavedConfirmed(e.target.checked)}
            />
            <span>我已妥善保存恢复码</span>
          </label>

          {finishError ? (
            <div role="alert" className={styles.alert}>
              {finishError}
            </div>
          ) : null}

          <Button
            variant="primary"
            fullWidth
            disabled={!savedConfirmed}
            loading={finishing}
            onClick={() => void handleFinish()}
          >
            完成
          </Button>
        </div>
      );
    }

    if (totpSetup.isPending) {
      return (
        <div className={styles.card} aria-busy="true">
          <h1 className={styles.title}>开启两步验证</h1>
          <Skeleton width="160px" height="160px" />
          <Skeleton lines={2} />
        </div>
      );
    }

    if (totpSetup.error || !totpSetup.data) {
      const message = isApiError(totpSetup.error)
        ? totpSetup.error.message
        : '加载两步验证配置失败，请重试';
      return (
        <div className={styles.card}>
          <h1 className={styles.title}>开启两步验证</h1>
          <ErrorState message={message} onRetry={restartTotpSetup} />
        </div>
      );
    }

    const setup = totpSetup.data;

    return (
      <form className={styles.card} onSubmit={handleTotpSubmit} noValidate>
        <h1 className={styles.title}>开启两步验证</h1>

        <div
          className={styles.qrBox}
          dangerouslySetInnerHTML={{ __html: setup.qrSvg }}
        />

        <CopyText text={setup.secret} />

        <Button variant="ghost" disabled={totpSubmitting} onClick={restartTotpSetup}>
          重新生成二维码
        </Button>

        <Field
          label="6 位验证码"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          placeholder="输入验证器里的 6 位数字"
          mono
          value={totpCode}
          onChange={handleTotpCodeChange}
          disabled={totpSubmitting}
        />

        {totpError ? (
          <div role="alert" className={styles.alert}>
            {totpError}
          </div>
        ) : null}

        <Button variant="primary" fullWidth type="submit" loading={totpSubmitting}>
          开启两步验证
        </Button>
      </form>
    );
  }

  return (
    <div className={styles.page}>
      <div className={styles.container}>
        <header className={styles.topBar}>
          <div className={styles.brand}>
            <span className={styles.brandIcon}>
              <Icon name="gate" />
            </span>
            <span className={styles.brandName}>Doorward</span>
          </div>

          <div className={styles.topBarRight}>
            <Button
              variant="ghost"
              onClick={logout}
            >
              退出
            </Button>
          </div>
        </header>

        {hasTwoSteps ? (
          <ol aria-label="首次设置步骤" className={styles.steps}>
            <li
              aria-current={currentStep === 1 ? 'step' : undefined}
              className={currentStep === 1 ? styles.stepActive : styles.stepIdle}
            >
              <span className={styles.stepNum}>1</span>
              改密码
            </li>
            <li aria-hidden="true" className={styles.stepLine} />
            <li
              aria-current={currentStep === 2 ? 'step' : undefined}
              className={currentStep === 2 ? styles.stepActive : styles.stepIdle}
            >
              <span className={styles.stepNum}>2</span>
              两步验证
            </li>
          </ol>
        ) : null}

        {user.mustChangePassword ? (
          <form className={styles.card} onSubmit={handlePasswordSubmit} noValidate>
            <h1 className={styles.title}>修改临时密码</h1>

            <Field
              label="当前密码"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => {
                setCurrentPassword(e.target.value);
                setPasswordError(null);
              }}
            />

            <Field
              label="新密码"
              type="password"
              autoComplete="new-password"
              hint="至少 10 位，不能与用户名相同"
              value={nextPassword}
              onChange={(e) => {
                const value = e.target.value;
                setNextPassword(value);
                setPasswordError(null);
                if (confirmError && value === confirmPassword) {
                  setConfirmError(undefined);
                }
              }}
            />

            <Field
              label="确认新密码"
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
            />

            {passwordError ? (
              <div role="alert" className={styles.alert}>
                {passwordError}
              </div>
            ) : null}

            <Button variant="primary" fullWidth type="submit" loading={passwordSubmitting}>
              修改密码
            </Button>
          </form>
        ) : (
          renderTotpStep()
        )}
      </div>
    </div>
  );
}
