import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { DesktopQuality, Settings } from '@contract';
import { getApi } from '../../api';
import { isApiError } from '../../api/client';
import { qualityLabel } from '../../lib/words';
import { SESSION_QUERY_KEY } from '../../shell/session';
import {
  Button,
  ErrorState,
  Field,
  Panel,
  Skeleton,
  Switch,
  useToast,
} from '../../ui';
import { SettingsLayout } from './SettingsLayout';
import styles from './SecuritySettingsPage.module.css';

const SETTINGS_QUERY_KEY = ['settings'] as const;

const QUALITY_OPTIONS: ReadonlyArray<DesktopQuality> = ['color64k', 'color256', 'gray'];

interface SecurityFormState {
  idleTimeoutMin: string;
  maxSessionHours: string;
  maxLoginFailures: string;
  lockoutMin: string;
  requireTotp: boolean;
  defaultDesktopQuality: DesktopQuality;
  notifyWebhookUrl: string;
}

type SettingsFieldKey = keyof Settings;

const KNOWN_FIELDS = new Set<string>([
  'idleTimeoutMin',
  'maxSessionHours',
  'maxLoginFailures',
  'lockoutMin',
  'requireTotp',
  'defaultDesktopQuality',
  'notifyWebhookUrl',
]);

function toFormState(s: Settings): SecurityFormState {
  return {
    idleTimeoutMin: String(s.idleTimeoutMin),
    maxSessionHours: String(s.maxSessionHours),
    maxLoginFailures: String(s.maxLoginFailures),
    lockoutMin: String(s.lockoutMin),
    requireTotp: s.requireTotp,
    defaultDesktopQuality: s.defaultDesktopQuality,
    notifyWebhookUrl: s.notifyWebhookUrl,
  };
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

/** 设置 · 安全页（仅管理员） */
export function SecuritySettingsPage() {
  const queryClient = useQueryClient();
  const toast = useToast();

  const settingsQuery = useQuery<Settings>({
    queryKey: SETTINGS_QUERY_KEY,
    queryFn: () => getApi().getSettings(),
  });

  const [form, setForm] = useState<SecurityFormState>({
    idleTimeoutMin: '',
    maxSessionHours: '',
    maxLoginFailures: '',
    lockoutMin: '',
    requireTotp: false,
    defaultDesktopQuality: 'color64k',
    notifyWebhookUrl: '',
  });
  const initializedRef = useRef(false);

  const [fieldErrors, setFieldErrors] = useState<Partial<Record<SettingsFieldKey, string>>>({});
  const [adjustedHints, setAdjustedHints] = useState<Partial<Record<SettingsFieldKey, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);

  useEffect(() => {
    if (!initializedRef.current && settingsQuery.data) {
      setForm(toFormState(settingsQuery.data));
      initializedRef.current = true;
    }
  }, [settingsQuery.data]);

  function clearFieldFeedback(key: SettingsFieldKey) {
    setFormError(null);
    setFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setAdjustedHints((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;

    const nextFieldErrors: Partial<Record<SettingsFieldKey, string>> = {};
    const numericKeys: ReadonlyArray<
      'idleTimeoutMin' | 'maxSessionHours' | 'maxLoginFailures' | 'lockoutMin'
    > = ['idleTimeoutMin', 'maxSessionHours', 'maxLoginFailures', 'lockoutMin'];

    for (const key of numericKeys) {
      const raw = form[key].trim();
      const parsed = Number(raw);
      if (raw === '' || !Number.isFinite(parsed)) {
        nextFieldErrors[key] = '请输入数字。';
      }
    }

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      setAdjustedHints({});
      setFormError(null);
      return;
    }

    const submitted: Settings = {
      idleTimeoutMin: Number(form.idleTimeoutMin),
      maxSessionHours: Number(form.maxSessionHours),
      maxLoginFailures: Number(form.maxLoginFailures),
      lockoutMin: Number(form.lockoutMin),
      requireTotp: form.requireTotp,
      defaultDesktopQuality: form.defaultDesktopQuality,
      notifyWebhookUrl: form.notifyWebhookUrl.trim(),
    };

    setFieldErrors({});
    setAdjustedHints({});
    setFormError(null);
    setSubmitting(true);

    try {
      const saved = await getApi().updateSettings(submitted);
      setForm(toFormState(saved));
      initializedRef.current = true;
      queryClient.setQueryData(SETTINGS_QUERY_KEY, saved);
      void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });

      const hints: Partial<Record<SettingsFieldKey, string>> = {};
      if (saved.idleTimeoutMin !== submitted.idleTimeoutMin) {
        hints.idleTimeoutMin = `保存后是 ${saved.idleTimeoutMin}`;
      }
      if (saved.maxSessionHours !== submitted.maxSessionHours) {
        hints.maxSessionHours = `保存后是 ${saved.maxSessionHours}`;
      }
      if (saved.maxLoginFailures !== submitted.maxLoginFailures) {
        hints.maxLoginFailures = `保存后是 ${saved.maxLoginFailures}`;
      }
      if (saved.lockoutMin !== submitted.lockoutMin) {
        hints.lockoutMin = `保存后是 ${saved.lockoutMin}`;
      }
      if (saved.requireTotp !== submitted.requireTotp) {
        hints.requireTotp = `保存后是 ${saved.requireTotp ? '开' : '关'}`;
      }
      if (saved.defaultDesktopQuality !== submitted.defaultDesktopQuality) {
        hints.defaultDesktopQuality = `保存后是 ${qualityLabel(saved.defaultDesktopQuality)}`;
      }
      if (saved.notifyWebhookUrl !== submitted.notifyWebhookUrl) {
        hints.notifyWebhookUrl = `保存后是 ${saved.notifyWebhookUrl || '空'}`;
      }

      setAdjustedHints(hints);
      setSubmitting(false);
      toast.show({ message: '已保存。', tone: 'success' });
    } catch (err) {
      setSubmitting(false);
      if (isApiError(err) && err.error === 'validation' && err.fields) {
        const mapped: Partial<Record<SettingsFieldKey, string>> = {};
        let hasUnknown = false;
        for (const [k, msg] of Object.entries(err.fields)) {
          if (KNOWN_FIELDS.has(k)) {
            mapped[k as SettingsFieldKey] = msg;
          } else {
            hasUnknown = true;
          }
        }
        setFieldErrors(mapped);
        if (hasUnknown || Object.keys(mapped).length === 0) {
          setFormError(err.message);
        }
      } else {
        setFormError(resolveErrorMessage(err, '保存设置失败，请再试一次。'));
      }
    }
  }

  async function handleTestWebhook() {
    if (testingWebhook) return;

    setTestingWebhook(true);
    try {
      const res = await getApi().testWebhook();
      toast.show({ message: res.message, tone: res.ok ? 'success' : 'error' });
    } catch (err) {
      toast.show({
        message: resolveErrorMessage(err, '发送测试通知失败，请再试一次。'),
        tone: 'error',
      });
    } finally {
      setTestingWebhook(false);
    }
  }

  function renderBody() {
    if (settingsQuery.isPending) {
      return <Skeleton lines={6} />;
    }

    if (settingsQuery.error) {
      return (
        <ErrorState
          message={resolveErrorMessage(settingsQuery.error, '安全设置读不到，请再试一次。')}
          onRetry={() => void settingsQuery.refetch()}
        />
      );
    }

    return (
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <div className={styles.numberGrid}>
          <Field
            label="无操作多久自动退出（分钟）"
            type="number"
            value={form.idleTimeoutMin}
            hint={adjustedHints.idleTimeoutMin}
            error={fieldErrors.idleTimeoutMin}
            onChange={(e) => {
              setForm((prev) => ({ ...prev, idleTimeoutMin: e.target.value }));
              clearFieldFeedback('idleTimeoutMin');
            }}
            disabled={submitting}
          />

          <Field
            label="一次登录最长多久（小时）"
            type="number"
            value={form.maxSessionHours}
            hint={adjustedHints.maxSessionHours}
            error={fieldErrors.maxSessionHours}
            onChange={(e) => {
              setForm((prev) => ({ ...prev, maxSessionHours: e.target.value }));
              clearFieldFeedback('maxSessionHours');
            }}
            disabled={submitting}
          />

          <Field
            label="连续输错几次锁定"
            type="number"
            value={form.maxLoginFailures}
            hint={adjustedHints.maxLoginFailures}
            error={fieldErrors.maxLoginFailures}
            onChange={(e) => {
              setForm((prev) => ({ ...prev, maxLoginFailures: e.target.value }));
              clearFieldFeedback('maxLoginFailures');
            }}
            disabled={submitting}
          />

          <Field
            label="锁定多久（分钟）"
            type="number"
            value={form.lockoutMin}
            hint={adjustedHints.lockoutMin}
            error={fieldErrors.lockoutMin}
            onChange={(e) => {
              setForm((prev) => ({ ...prev, lockoutMin: e.target.value }));
              clearFieldFeedback('lockoutMin');
            }}
            disabled={submitting}
          />
        </div>

        <div className={styles.switchBlock}>
          <Switch
            label="强制两步验证"
            checked={form.requireTotp}
            onChange={(checked) => {
              setForm((prev) => ({ ...prev, requireTotp: checked }));
              clearFieldFeedback('requireTotp');
            }}
            disabled={submitting}
          />
          {adjustedHints.requireTotp ? (
            <span className={styles.fieldHint}>{adjustedHints.requireTotp}</span>
          ) : null}
          {fieldErrors.requireTotp ? (
            <span className={styles.fieldError}>{fieldErrors.requireTotp}</span>
          ) : null}
        </div>

        <Field
          as="select"
          label="远程桌面默认画质"
          value={form.defaultDesktopQuality}
          hint={adjustedHints.defaultDesktopQuality}
          error={fieldErrors.defaultDesktopQuality}
          onChange={(e) => {
            setForm((prev) => ({
              ...prev,
              defaultDesktopQuality: e.target.value as DesktopQuality,
            }));
            clearFieldFeedback('defaultDesktopQuality');
          }}
          disabled={submitting}
        >
          {QUALITY_OPTIONS.map((q) => (
            <option key={q} value={q}>
              {qualityLabel(q)}
            </option>
          ))}
        </Field>

        <div className={styles.webhookRow}>
          <Field
            className={styles.webhookField}
            label="通知地址"
            type="url"
            mono
            value={form.notifyWebhookUrl}
            hint={adjustedHints.notifyWebhookUrl}
            error={fieldErrors.notifyWebhookUrl}
            onChange={(e) => {
              setForm((prev) => ({ ...prev, notifyWebhookUrl: e.target.value }));
              clearFieldFeedback('notifyWebhookUrl');
            }}
            disabled={submitting}
          />
          <Button
            variant="secondary"
            className={styles.webhookTestBtn}
            loading={testingWebhook}
            disabled={submitting}
            onClick={() => void handleTestWebhook()}
          >
            发一条测试
          </Button>
        </div>

        {formError ? (
          <div role="alert" className={styles.alert}>
            {formError}
          </div>
        ) : null}

        <div className={styles.actions}>
          <Button variant="primary" type="submit" loading={submitting}>
            保存
          </Button>
        </div>
      </form>
    );
  }

  return (
    <SettingsLayout activeTab="security">
      <Panel>{renderBody()}</Panel>
    </SettingsLayout>
  );
}
