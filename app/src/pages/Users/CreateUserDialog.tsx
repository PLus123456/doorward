import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Role } from '@contract';
import { getApi } from '../../api';
import { isApiError, isReauthCancelledError } from '../../api/client';
import { Button, Dialog, Field } from '../../ui';
import { RoleRadioGroup } from './RoleRadioGroup';
import styles from './CreateUserDialog.module.css';

export interface CreateUserDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (tempPassword: string) => void;
}

type FieldName = 'username' | 'displayName' | 'role';
type FieldErrors = Partial<Record<FieldName, string>>;

const KNOWN_FIELDS = new Set<FieldName>(['username', 'displayName', 'role']);

/** 添加用户弹窗（管理员） */
export function CreateUserDialog({
  open,
  onClose,
  onCreated,
}: CreateUserDialogProps) {
  const queryClient = useQueryClient();

  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // 每次打开弹窗时重置表单状态
  useEffect(() => {
    if (!open) return;
    setUsername('');
    setDisplayName('');
    setRole('viewer');
    setFieldErrors({});
    setFormError(null);
    setSubmitting(false);
  }, [open]);

  function clearFieldError(field: FieldName) {
    setFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  function handleSafeClose() {
    if (!submitting) {
      onClose();
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;

    setFieldErrors({});
    setFormError(null);
    setSubmitting(true);

    try {
      const res = await getApi().createUser({
        username: username.trim(),
        displayName: displayName.trim(),
        role,
      });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      setSubmitting(false);
      onCreated(res.tempPassword);
    } catch (err) {
      setSubmitting(false);
      if (isReauthCancelledError(err)) return;
      if (isApiError(err)) {
        if (err.error === 'duplicate') {
          setFieldErrors({ username: err.message });
          return;
        }
        if (err.error === 'validation' && err.fields) {
          const mapped: FieldErrors = {};
          const unmapped: string[] = [];
          for (const [key, msg] of Object.entries(err.fields)) {
            if (KNOWN_FIELDS.has(key as FieldName)) {
              mapped[key as FieldName] = msg;
            } else if (msg) {
              unmapped.push(msg);
            }
          }
          setFieldErrors(mapped);
          if (unmapped.length > 0 || Object.keys(mapped).length === 0) {
            setFormError(unmapped[0] ?? err.message);
          }
          return;
        }
        setFormError(err.message);
        return;
      }

      setFormError(
        err instanceof Error && err.message ? err.message : '无法连接服务器，添加未完成，请重试',
      );
    }
  }

  return (
    <Dialog
      open={open}
      onClose={handleSafeClose}
      title="添加用户"
      maxWidth={480}
      closeOnOverlayClick={!submitting}
    >
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <Field
          label="用户名"
          mono
          value={username}
          onChange={(e) => {
            setUsername(e.target.value);
            clearFieldError('username');
            setFormError(null);
          }}
          hint="3–32 位小写字母或数字"
          error={fieldErrors.username}
          autoComplete="off"
          disabled={submitting}
          required
        />

        <Field
          label="显示名"
          value={displayName}
          onChange={(e) => {
            setDisplayName(e.target.value);
            clearFieldError('displayName');
            setFormError(null);
          }}
          error={fieldErrors.displayName}
          autoComplete="off"
          disabled={submitting}
          required
        />

        <RoleRadioGroup
          value={role}
          onChange={(nextRole) => {
            setRole(nextRole);
            clearFieldError('role');
            setFormError(null);
          }}
          disabled={submitting}
          error={fieldErrors.role}
        />

        {formError ? (
          <div role="alert" className={styles.alert}>
            {formError}
          </div>
        ) : null}

        <div className={styles.actions}>
          <Button variant="secondary" onClick={handleSafeClose} disabled={submitting}>
            取消
          </Button>
          <Button type="submit" variant="primary" loading={submitting}>
            添加
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
