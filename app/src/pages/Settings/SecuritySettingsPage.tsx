import { useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { DesktopQuality, Settings } from '@contract';
import { getApi } from '../../api';
import { isApiError, isReauthCancelledError } from '../../api/client';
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
  notifyWebhookEnabled?: boolean;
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

  const [draft, setDraft] = useState<SecurityFormState | null>(null);
  const form = draft ?? (settingsQuery.data ? toFormState(settingsQuery.data) : null);
  const savedWebhookEnabled = Boolean(settingsQuery.data?.notifyWebhookUrl);
  const webhookEnabled = form?.notifyWebhookEnabled ?? savedWebhookEnabled;

  const [fieldErrors, setFieldErrors] = useState<Partial<Record<SettingsFieldKey, string>>>({});
  const [adjustedHints, setAdjustedHints] = useState<Partial<Record<SettingsFieldKey, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);

  function updateDraft(patch: Partial<SecurityFormState>) {
    setDraft((prev) => {
      const base = prev ?? (settingsQuery.data ? toFormState(settingsQuery.data) : null);
      return base ? { ...base, ...patch } : prev;
    });
  }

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
    if (submitting || !form) return;

    const nextFieldErrors: Partial<Record<SettingsFieldKey, string>> = {};
    const numericKeys: ReadonlyArray<
      'idleTimeoutMin' | 'maxSessionHours' | 'maxLoginFailures' | 'lockoutMin'
    > = ['idleTimeoutMin', 'maxSessionHours', 'maxLoginFailures', 'lockoutMin'];

    for (const key of numericKeys) {
      const raw = form[key].trim();
      const parsed = Number(raw);
      if (raw === '' || !Number.isFinite(parsed)) {
        nextFieldErrors[key] = '请输入有效数字';
      }
    }

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      setAdjustedHints({});
      setFormError(null);
      return;
    }

    const submitted: Partial<Settings> = {
      idleTimeoutMin: Number(form.idleTimeoutMin),
      maxSessionHours: Number(form.maxSessionHours),
      maxLoginFailures: Number(form.maxLoginFailures),
      lockoutMin: Number(form.lockoutMin),
      requireTotp: form.requireTotp,
      defaultDesktopQuality: form.defaultDesktopQuality,
    };
    if (webhookEnabled !== savedWebhookEnabled) submitted.notifyWebhookUrl = webhookEnabled ? 'configured' : '';

    setFieldErrors({});
    setAdjustedHints({});
    setFormError(null);
    setSubmitting(true);

    try {
      const saved = await getApi().updateSettings(submitted);
      queryClient.setQueryData(SETTINGS_QUERY_KEY, saved);
      setDraft(null);
      void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });

      const hints: Partial<Record<SettingsFieldKey, string>> = {};
      if (saved.idleTimeoutMin !== submitted.idleTimeoutMin) {
        hints.idleTimeoutMin = `保存后已调整为 ${saved.idleTimeoutMin}`;
      }
      if (saved.maxSessionHours !== submitted.maxSessionHours) {
        hints.maxSessionHours = `保存后已调整为 ${saved.maxSessionHours}`;
      }
      if (saved.maxLoginFailures !== submitted.maxLoginFailures) {
        hints.maxLoginFailures = `保存后已调整为 ${saved.maxLoginFailures}`;
      }
      if (saved.lockoutMin !== submitted.lockoutMin) {
        hints.lockoutMin = `保存后已调整为 ${saved.lockoutMin}`;
      }
      if (saved.requireTotp !== submitted.requireTotp) {
        hints.requireTotp = `保存后已调整为 ${saved.requireTotp ? '开' : '关'}`;
      }
      if (saved.defaultDesktopQuality !== submitted.defaultDesktopQuality) {
        hints.defaultDesktopQuality = `保存后已调整为 ${qualityLabel(saved.defaultDesktopQuality)}`;
      }
      if (Boolean(saved.notifyWebhookUrl) !== webhookEnabled) {
        hints.notifyWebhookUrl = `保存后已调整为 ${saved.notifyWebhookUrl ? '开' : '关'}`;
      }

      setAdjustedHints(hints);
      setSubmitting(false);
      toast.show({ message: '已保存', tone: 'success' });
    } catch (err) {
      setSubmitting(false);
      if (isReauthCancelledError(err)) return;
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
        setFormError(resolveErrorMessage(err, '保存设置失败，请重试'));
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
        message: resolveErrorMessage(err, '发送测试通知失败，请重试'),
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

    if (settingsQuery.error && !settingsQuery.data) {
      return (
        <ErrorState
          message={resolveErrorMessage(settingsQuery.error, '无法获取安全设置，请重试')}
          onRetry={() => void settingsQuery.refetch()}
        />
      );
    }

    if (!form) {
      return <Skeleton lines={6} />;
    }

    return (
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <div className={styles.numberGrid}>
          <Field
            label="闲置自动退出（分钟）"
            type="number"
            value={form.idleTimeoutMin}
            hint={adjustedHints.idleTimeoutMin}
            error={fieldErrors.idleTimeoutMin}
            onChange={(e) => {
              updateDraft({ idleTimeoutMin: e.target.value });
              clearFieldFeedback('idleTimeoutMin');
            }}
            disabled={submitting}
          />

          <Field
            label="单次登录最长有效（小时）"
            type="number"
            value={form.maxSessionHours}
            hint={adjustedHints.maxSessionHours}
            error={fieldErrors.maxSessionHours}
            onChange={(e) => {
              updateDraft({ maxSessionHours: e.target.value });
              clearFieldFeedback('maxSessionHours');
            }}
            disabled={submitting}
          />

          <Field
            label="连续输错锁定次数"
            type="number"
            value={form.maxLoginFailures}
            hint={adjustedHints.maxLoginFailures}
            error={fieldErrors.maxLoginFailures}
            onChange={(e) => {
              updateDraft({ maxLoginFailures: e.target.value });
              clearFieldFeedback('maxLoginFailures');
            }}
            disabled={submitting}
          />

          <Field
            label="锁定时长（分钟）"
            type="number"
            value={form.lockoutMin}
            hint={adjustedHints.lockoutMin}
            error={fieldErrors.lockoutMin}
            onChange={(e) => {
              updateDraft({ lockoutMin: e.target.value });
              clearFieldFeedback('lockoutMin');
            }}
            disabled={submitting}
          />
        </div>

        <div className={styles.switchBlock}>
          <Switch
            label="全员强制两步验证"
            checked={form.requireTotp}
            onChange={(checked) => {
              updateDraft({ requireTotp: checked });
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
            updateDraft({ defaultDesktopQuality: e.target.value as DesktopQuality });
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
          <div className={`${styles.switchBlock} ${styles.webhookField}`}>
            <Switch
              label="告警通知（Webhook）"
              checked={webhookEnabled}
              onChange={(checked) => {
                updateDraft({ notifyWebhookEnabled: checked });
                clearFieldFeedback('notifyWebhookUrl');
              }}
              disabled={submitting}
            />
            <span className={styles.fieldHint}>接收地址由服务器配置文件管理。目前只会发测试通知，还没有事件会触发告警。</span>
            {adjustedHints.notifyWebhookUrl ? (
              <span className={styles.fieldHint}>{adjustedHints.notifyWebhookUrl}</span>
            ) : null}
            {fieldErrors.notifyWebhookUrl ? (
              <span className={styles.fieldError}>{fieldErrors.notifyWebhookUrl}</span>
            ) : null}
          </div>
          <Button
            variant="secondary"
            loading={testingWebhook}
            disabled={submitting}
            onClick={() => void handleTestWebhook()}
          >
            发送测试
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
