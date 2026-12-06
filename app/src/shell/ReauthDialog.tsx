import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { getApi } from '../api';
import { isApiError, setReauthHandler } from '../api/client';
import { formatCountdown } from '../lib/format';
import { Button, Dialog, Field } from '../ui';
import styles from './ReauthDialog.module.css';

const DEFAULT_LOCK_SECONDS = 60;

type LockKind = 'locked' | 'rate_limited';

/** 全站共用「再验证一次」弹窗：任何接口返回 403 reauth_required 时触发 */
export function ReauthDialog() {
  const formId = useId();

  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lockSeconds, setLockSeconds] = useState(0);
  const [lockKind, setLockKind] = useState<LockKind>('locked');
  const [rateLimitMessage, setRateLimitMessage] = useState<string | null>(null);

  const resolverRef = useRef<((verified: boolean) => void) | null>(null);

  const finish = useCallback((verified: boolean) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setOpen(false);
    setPassword('');
    setCode('');
    setSubmitting(false);
    setErrorMessage(null);
    setLockSeconds(0);
    setRateLimitMessage(null);
    resolve?.(verified);
  }, []);

  useEffect(() => {
    const handleRequest = (): Promise<boolean> => {
      return new Promise<boolean>((resolve) => {
        if (resolverRef.current) {
          resolverRef.current(false);
        }
        resolverRef.current = resolve;
        setPassword('');
        setCode('');
        setSubmitting(false);
        setErrorMessage(null);
        setLockSeconds(0);
        setRateLimitMessage(null);
        setOpen(true);
      });
    };

    const handleCancel = () => {
      if (resolverRef.current) {
        finish(false);
      }
    };

    setReauthHandler(handleRequest, handleCancel);
    return () => {
      setReauthHandler(null, null);
      if (resolverRef.current) {
        resolverRef.current(false);
        resolverRef.current = null;
      }
    };
  }, [finish]);

  const isLocked = lockSeconds > 0;
  useEffect(() => {
    if (!isLocked) return;
    const timer = window.setInterval(() => {
      setLockSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isLocked]);

  function handleClose() {
    if (submitting) return;
    finish(false);
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting || lockSeconds > 0) return;

    setSubmitting(true);
    setErrorMessage(null);

    try {
      await getApi().reauth({
        password,
        code: code.trim(),
      });
      finish(true);
    } catch (err) {
      setSubmitting(false);
      if (isApiError(err)) {
        if (err.status === 401 && err.error === 'unauthenticated') {
          finish(false);
          return;
        }
        if (err.error === 'bad_credentials') {
          setErrorMessage('密码错误');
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
      setErrorMessage('无法连接服务器，请重试');
    }
  }

  const displayedError =
    lockSeconds > 0
      ? lockKind === 'locked'
        ? `输错次数过多，${formatCountdown(lockSeconds)}后再试`
        : `${rateLimitMessage ? rateLimitMessage.replace(/[。.]$/, '') : '请求太频繁'}，${formatCountdown(lockSeconds)}后再试`
      : errorMessage;

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      title="请重新验证身份"
      maxWidth={420}
      closeOnOverlayClick={!submitting}
      closeOnEscape={!submitting}
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={submitting}>
            取消
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            loading={submitting}
            disabled={isLocked}
          >
            验证
          </Button>
        </>
      }
    >
      <form id={formId} className={styles.form} onSubmit={handleSubmit} noValidate>
        <Field
          label="密码"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            setErrorMessage(null);
          }}
          disabled={submitting}
        />

        <Field
          label="6 位验证码"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          placeholder="输入验证器里的 6 位数字"
          mono
          value={code}
          onChange={(e) => {
            setCode(e.target.value.replace(/\D/g, '').slice(0, 6));
            setErrorMessage(null);
          }}
          disabled={submitting}
        />

        {displayedError ? (
          <div role="alert" className={styles.alert}>
            {displayedError}
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}
