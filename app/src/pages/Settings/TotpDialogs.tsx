import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { TotpSetup } from '@contract';
import { getApi } from '../../api';
import { isApiError, isReauthCancelledError } from '../../api/client';
import { SESSION_QUERY_KEY, isUnauthenticatedError } from '../../shell/session';
import {
  Button,
  CopyText,
  Dialog,
  ErrorState,
  Field,
  Skeleton,
  useToast,
} from '../../ui';
import styles from './TotpDialogs.module.css';

const TOTP_SETUP_QUERY_KEY = ['account-totp-setup'] as const;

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

export interface TotpDialogProps {
  open: boolean;
  onClose: () => void;
}

/** 开启两步验证弹窗：扫码绑定、校验验证码并展示恢复码 */
export function EnableTotpDialog({ open, onClose }: TotpDialogProps) {
  const queryClient = useQueryClient();
  const formId = useId();

  const [totpCode, setTotpCode] = useState('');
  const [totpError, setTotpError] = useState<string | null>(null);
  const [totpSubmitting, setTotpSubmitting] = useState(false);
  const totpSubmittingRef = useRef(false);

  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // 关闭时重置临时状态并清除密钥缓存，确保下次打开重新生成
  useEffect(() => {
    if (!open) {
      setTotpCode('');
      setTotpError(null);
      setTotpSubmitting(false);
      totpSubmittingRef.current = false;
      setRecoveryCodes(null);
      setSavedConfirmed(false);
      setCopiedCodes(false);
      setFinishing(false);
      setFinishError(null);
      queryClient.removeQueries({ queryKey: TOTP_SETUP_QUERY_KEY });
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    }
  }, [open, queryClient]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const setupQuery = useQuery<TotpSetup>({
    queryKey: TOTP_SETUP_QUERY_KEY,
    queryFn: () => getApi().setupTotp(),
    enabled: open && recoveryCodes === null,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });

  function handleSafeClose() {
    if (recoveryCodes !== null) return;
    if (totpSubmitting || finishing) return;
    onClose();
  }

  async function submitEnableTotp(digits: string) {
    if (totpSubmittingRef.current) return;

    totpSubmittingRef.current = true;
    setTotpSubmitting(true);
    setTotpError(null);

    try {
      const res = await getApi().enableTotp({ code: digits });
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

  function handleCodeChange(e: ChangeEvent<HTMLInputElement>) {
    const digits = e.target.value.replace(/\D/g, '').slice(0, 6);
    setTotpCode(digits);
    setTotpError(null);
    if (digits.length === 6 && !totpSubmittingRef.current) {
      void submitEnableTotp(digits);
    }
  }

  function handleEnableSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void submitEnableTotp(totpCode);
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
      setFinishing(false);
      onClose();
    } catch (err) {
      setFinishing(false);
      if (isUnauthenticatedError(err)) {
        onClose();
        return;
      }
      if (isApiError(err)) {
        setFinishError(err.message);
      } else {
        setFinishError('刷新会话失败，请重试');
      }
    }
  }

  if (recoveryCodes !== null) {
    return (
      <Dialog
        open={open}
        onClose={handleSafeClose}
        title="恢复码"
        maxWidth={440}
        closeOnOverlayClick={false}
        closeOnEscape={false}
        footer={
          <Button
            variant="primary"
            disabled={!savedConfirmed}
            loading={finishing}
            onClick={() => void handleFinish()}
          >
            完成
          </Button>
        }
      >
        <div className={styles.stack}>
          <div role="status" className={styles.warningBanner}>
            恢复码仅显示这一次，关闭后无法再次查看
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
        </div>
      </Dialog>
    );
  }

  const footer = (
    <>
      <Button variant="secondary" onClick={handleSafeClose} disabled={totpSubmitting}>
        取消
      </Button>
      {setupQuery.data ? (
        <Button variant="primary" type="submit" form={formId} loading={totpSubmitting}>
          开启两步验证
        </Button>
      ) : null}
    </>
  );

  return (
    <Dialog
      open={open}
      onClose={handleSafeClose}
      title="开启两步验证"
      maxWidth={440}
      closeOnOverlayClick={!totpSubmitting}
      footer={footer}
    >
      {setupQuery.isPending ? (
        <div className={styles.stack} aria-busy="true">
          <Skeleton width={160} height={160} />
          <Skeleton lines={2} />
        </div>
      ) : setupQuery.error || !setupQuery.data ? (
        <ErrorState
          message={
            isApiError(setupQuery.error)
              ? setupQuery.error.message
              : '获取两步验证配置失败，请重试'
          }
          onRetry={() => void setupQuery.refetch()}
        />
      ) : (
        <form id={formId} className={styles.form} onSubmit={handleEnableSubmit} noValidate>
          <div
            className={styles.qrBox}
            dangerouslySetInnerHTML={{ __html: setupQuery.data.qrSvg }}
          />

          <CopyText text={setupQuery.data.secret} />

          <Field
            label="6 位验证码"
            placeholder="输入验证器里的 6 位数字"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            mono
            value={totpCode}
            onChange={handleCodeChange}
            disabled={totpSubmitting}
          />

          {totpError ? (
            <div role="alert" className={styles.alert}>
              {totpError}
            </div>
          ) : null}
        </form>
      )}
    </Dialog>
  );
}

/** 关闭两步验证弹窗：输入当前密码与验证码确认 */
export function DisableTotpDialog({ open, onClose }: TotpDialogProps) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const formId = useId();

  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) {
      setPassword('');
      setCode('');
      setError(null);
      setSubmitting(false);
    }
  }, [open]);

  function handleSafeClose() {
    if (!submitting) {
      onClose();
    }
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;

    setSubmitting(true);
    setError(null);

    try {
      await getApi().disableTotp({ password, code });
      try {
        const nextSession = await getApi().getSession();
        queryClient.setQueryData(SESSION_QUERY_KEY, nextSession);
      } catch {
        void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
      }
      toast.show({ message: '已关闭两步验证', tone: 'success' });
      setSubmitting(false);
      onClose();
    } catch (err) {
      setSubmitting(false);
      if (isReauthCancelledError(err)) return;
      if (isApiError(err)) {
        setError(err.message);
      } else {
        setError(
          err instanceof Error && err.message ? err.message : '关闭两步验证失败，请重试',
        );
      }
    }
  }

  const footer = (
    <>
      <Button variant="secondary" onClick={handleSafeClose} disabled={submitting}>
        取消
      </Button>
      <Button variant="primary" type="submit" form={formId} loading={submitting}>
        关闭两步验证
      </Button>
    </>
  );

  return (
    <Dialog
      open={open}
      onClose={handleSafeClose}
      title="关闭两步验证"
      maxWidth={440}
      closeOnOverlayClick={!submitting}
      footer={footer}
    >
      <form id={formId} className={styles.form} onSubmit={handleSubmit} noValidate>
        <Field
          label="当前密码"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            setError(null);
          }}
          disabled={submitting}
        />

        <Field
          label="验证码"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          mono
          value={code}
          onChange={(e) => {
            setCode(e.target.value.replace(/\D/g, '').slice(0, 6));
            setError(null);
          }}
          disabled={submitting}
        />

        {error ? (
          <div role="alert" className={styles.alert}>
            {error}
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}
