import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { getApi } from '../../api';
import { isApiError } from '../../api/client';
import { formatCountdown } from '../../lib/format';
import { SESSION_QUERY_KEY, safeFromPath, useSession } from '../../shell/session';
import { Button, Field, Icon } from '../../ui';
import styles from './LoginPage.module.css';

type LoginStepMode = 'password' | 'totp';
type TotpInputMode = 'code' | 'recovery';

const DEFAULT_LOCK_SECONDS = 60;

/** 登录页：支持密码与两步验证（验证码或恢复码）两步流程 */
export function LoginPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const sessionQuery = useSession();

  const [step, setStep] = useState<LoginStepMode>('password');
  const [totpMode, setTotpMode] = useState<TotpInputMode>('code');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lockSeconds, setLockSeconds] = useState(0);
  const [lockKind, setLockKind] = useState<'locked' | 'rate_limited'>('locked');
  const [rateLimitMessage, setRateLimitMessage] = useState<string | null>(null);

  // 用 ref 防止输满 6 位自动提交与表单提交同时触发重复请求
  const submittingRef = useRef(false);

  const isLocked = lockSeconds > 0;
  useEffect(() => {
    if (!isLocked) return;
    const timer = window.setInterval(() => {
      setLockSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isLocked]);

  if (sessionQuery.data) {
    const { user } = sessionQuery.data;
    if (user.mustChangePassword || user.mustEnrollTotp) {
      return <Navigate to="/setup" replace />;
    }
    return <Navigate to={safeFromPath(searchParams.get('from'))} replace />;
  }

  const isExpired = searchParams.get('expired') === '1';
  const fromPath = safeFromPath(searchParams.get('from'));

  function applyAuthError(err: unknown) {
    if (isApiError(err)) {
      if (err.error === 'bad_credentials') {
        setErrorMessage('用户名或密码错误');
        return;
      }
      if (err.error === 'bad_code') {
        setErrorMessage('验证码错误');
        return;
      }
      if (err.status === 429 || err.error === 'locked' || err.error === 'rate_limited') {
        const sec =
          typeof err.retryAfterSec === 'number' && err.retryAfterSec > 0
            ? Math.ceil(err.retryAfterSec)
            : DEFAULT_LOCK_SECONDS;
        setLockKind(err.error === 'locked' ? 'locked' : 'rate_limited');
        setRateLimitMessage(err.message);
        setErrorMessage(null);
        setLockSeconds(sec);
        return;
      }
      setErrorMessage(err.message);
      return;
    }
    setErrorMessage(err instanceof Error && err.message ? err.message : '无法连接服务器，请稍后重试');
  }

  async function completeLogin() {
    const session = await getApi().getSession();
    queryClient.setQueryData(SESSION_QUERY_KEY, session);
    if (session.user.mustChangePassword || session.user.mustEnrollTotp) {
      void navigate('/setup', { replace: true });
    } else {
      void navigate(fromPath, { replace: true });
    }
  }

  async function handlePasswordSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submittingRef.current || lockSeconds > 0) return;

    submittingRef.current = true;
    setSubmitting(true);
    setErrorMessage(null);

    try {
      const res = await getApi().login({
        username: username.trim(),
        password,
      });
      if (res.next === 'totp') {
        submittingRef.current = false;
        setSubmitting(false);
        setStep('totp');
        setTotpMode('code');
        setCode('');
        setRecoveryCode('');
        setErrorMessage(null);
        return;
      }
      await completeLogin();
    } catch (err) {
      submittingRef.current = false;
      setSubmitting(false);
      applyAuthError(err);
    }
  }

  async function submitTotpPayload(payload: { code: string } | { recoveryCode: string }) {
    if (submittingRef.current || lockSeconds > 0) return;

    submittingRef.current = true;
    setSubmitting(true);
    setErrorMessage(null);

    try {
      await getApi().submitTotp(payload);
      await completeLogin();
    } catch (err) {
      submittingRef.current = false;
      setSubmitting(false);
      applyAuthError(err);
    }
  }

  function handleCodeChange(e: ChangeEvent<HTMLInputElement>) {
    const digits = e.target.value.replace(/\D/g, '').slice(0, 6);
    setCode(digits);
    setErrorMessage(null);
    if (digits.length === 6 && lockSeconds <= 0 && !submittingRef.current) {
      void submitTotpPayload({ code: digits });
    }
  }

  function handleTotpSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (totpMode === 'code') {
      void submitTotpPayload({ code });
    } else {
      void submitTotpPayload({ recoveryCode: recoveryCode.trim() });
    }
  }

  function handleBackToPassword() {
    if (submittingRef.current) return;
    setStep('password');
    setTotpMode('code');
    setCode('');
    setRecoveryCode('');
    setErrorMessage(null);
  }

  const displayedError =
    lockSeconds > 0
      ? lockKind === 'locked'
        ? `输错次数过多，${formatCountdown(lockSeconds)}后再试`
        : `${rateLimitMessage ? rateLimitMessage.replace(/[。.]$/, '') : '请求太频繁'}，${formatCountdown(lockSeconds)}后再试`
      : errorMessage;

  return (
    <div className={styles.page}>
      <div className={styles.container}>
        <div className={styles.brand}>
          <span className={styles.brandIcon}>
            <Icon name="gate" />
          </span>
          <span className={styles.brandName}>Doorward</span>
        </div>

        <ol aria-label="登录步骤" className={styles.steps}>
          <li
            aria-current={step === 'password' ? 'step' : undefined}
            className={step === 'password' ? styles.stepActive : styles.stepIdle}
          >
            <span className={styles.stepNum}>1</span>
            密码
          </li>
          <li aria-hidden="true" className={styles.stepLine} />
          <li
            aria-current={step === 'totp' ? 'step' : undefined}
            className={step === 'totp' ? styles.stepActive : styles.stepIdle}
          >
            <span className={styles.stepNum}>2</span>
            验证码
          </li>
        </ol>

        {isExpired ? (
          <div role="status" className={styles.expiredBanner}>
            登录已过期，请重新登录
          </div>
        ) : null}

        {step === 'password' ? (
          <form className={styles.card} onSubmit={handlePasswordSubmit} noValidate>
            <h1 className={styles.title}>登录</h1>

            <Field
              label="用户名"
              type="text"
              autoComplete="username"
              placeholder="请输入用户名"
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                setErrorMessage(null);
              }}
            />

            <Field
              label="密码"
              type="password"
              autoComplete="current-password"
              placeholder="请输入密码"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setErrorMessage(null);
              }}
            />

            {displayedError ? (
              <div role="alert" className={styles.alert}>
                {displayedError}
              </div>
            ) : null}

            <Button
              variant="primary"
              fullWidth
              type="submit"
              loading={submitting}
              disabled={isLocked}
            >
              下一步
            </Button>
          </form>
        ) : (
          <form className={styles.card} onSubmit={handleTotpSubmit} noValidate>
            <h1 className={styles.title}>登录</h1>

            {totpMode === 'code' ? (
              <Field
                label="6 位验证码"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="输入验证器里的 6 位数字"
                mono
                value={code}
                onChange={handleCodeChange}
              />
            ) : (
              <Field
                label="恢复码"
                type="text"
                autoComplete="off"
                placeholder="请输入恢复码"
                mono
                value={recoveryCode}
                onChange={(e) => {
                  setRecoveryCode(e.target.value);
                  setErrorMessage(null);
                }}
              />
            )}

            {displayedError ? (
              <div role="alert" className={styles.alert}>
                {displayedError}
              </div>
            ) : null}

            <div className={styles.actions}>
              <Button
                variant="primary"
                fullWidth
                type="submit"
                loading={submitting}
                disabled={isLocked}
              >
                登录
              </Button>

              {totpMode === 'code' ? (
                <Button
                  variant="ghost"
                  fullWidth
                  disabled={submitting}
                  onClick={() => {
                    setTotpMode('recovery');
                    setErrorMessage(null);
                  }}
                >
                  改用恢复码
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  fullWidth
                  disabled={submitting}
                  onClick={() => {
                    setTotpMode('code');
                    setErrorMessage(null);
                  }}
                >
                  改用验证码
                </Button>
              )}

              <Button
                variant="secondary"
                fullWidth
                disabled={submitting}
                onClick={handleBackToPassword}
              >
                返回
              </Button>
            </div>
          </form>
        )}

        <div className={styles.footerNote}>
          <Icon name="lock" />
          <span>每次登录（无论成败）都会记录</span>
        </div>
      </div>
    </div>
  );
}
