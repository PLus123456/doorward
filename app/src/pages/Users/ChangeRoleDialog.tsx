import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Role, User } from '@contract';
import { getApi } from '../../api';
import { isApiError, isReauthCancelledError } from '../../api/client';
import { Button, Dialog, useToast } from '../../ui';
import { RoleRadioGroup } from './RoleRadioGroup';
import styles from './ChangeRoleDialog.module.css';

export interface ChangeRoleDialogProps {
  open: boolean;
  onClose: () => void;
  user: User | null;
}

/** 改角色弹窗 */
export function ChangeRoleDialog({ open, onClose, user }: ChangeRoleDialogProps) {
  const queryClient = useQueryClient();
  const toast = useToast();

  const [role, setRole] = useState<Role>('viewer');
  const [submitting, setSubmitting] = useState(false);

  // 打开或切换用户时重置初始角色为当前用户角色
  useEffect(() => {
    if (open && user) {
      setRole(user.role);
      setSubmitting(false);
    }
  }, [open, user]);

  if (!user) {
    return null;
  }

  function handleSafeClose() {
    if (!submitting) {
      onClose();
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user || submitting) return;

    setSubmitting(true);
    try {
      await getApi().updateUser(user.id, { role });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      toast.show({ message: '已保存', tone: 'success' });
      setSubmitting(false);
      onClose();
    } catch (err) {
      setSubmitting(false);
      if (isReauthCancelledError(err)) return;
      const message = isApiError(err)
        ? err.message
        : err instanceof Error && err.message
          ? err.message
          : '无法连接服务器，保存未完成，请重试';
      toast.show({ message, tone: 'error' });
    }
  }

  return (
    <Dialog
      open={open}
      onClose={handleSafeClose}
      title={`改角色：${user.username}`}
      maxWidth={480}
      closeOnOverlayClick={!submitting}
    >
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <RoleRadioGroup value={role} onChange={setRole} disabled={submitting} />
        <div className={styles.actions}>
          <Button variant="secondary" onClick={handleSafeClose} disabled={submitting}>
            取消
          </Button>
          <Button type="submit" variant="primary" loading={submitting}>
            保存
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
