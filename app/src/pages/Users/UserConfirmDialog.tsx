import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { User } from '@contract';
import { getApi } from '../../api';
import { isApiError } from '../../api/client';
import { Button, Dialog, useToast } from '../../ui';
import styles from './UserConfirmDialog.module.css';

export type ConfirmUserAction =
  | { kind: 'reset-password'; user: User }
  | { kind: 'reset-totp'; user: User };

export interface UserConfirmDialogProps {
  action: ConfirmUserAction | null;
  onClose: () => void;
  onTempPassword: (tempPassword: string) => void;
}

/** 重置密码 / 重置两步验证二次确认弹窗 */
export function UserConfirmDialog({
  action,
  onClose,
  onTempPassword,
}: UserConfirmDialogProps) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (action) {
      setSubmitting(false);
    }
  }, [action]);

  if (!action) {
    return null;
  }

  const isPassword = action.kind === 'reset-password';
  const { user } = action;

  function handleSafeClose() {
    if (!submitting) {
      onClose();
    }
  }

  async function handleConfirm() {
    if (submitting) return;
    setSubmitting(true);

    try {
      if (isPassword) {
        const res = await getApi().resetUserPassword(user.id);
        void queryClient.invalidateQueries({ queryKey: ['users'] });
        setSubmitting(false);
        onTempPassword(res.tempPassword);
        return;
      }

      await getApi().resetUserTotp(user.id);
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      toast.show({ message: '已重置两步验证。', tone: 'success' });
      setSubmitting(false);
      onClose();
    } catch (err) {
      setSubmitting(false);
      const message = isApiError(err)
        ? err.message
        : err instanceof Error && err.message
          ? err.message
          : '操作失败，请稍后再试。';
      toast.show({ message, tone: 'error' });
    }
  }

  return (
    <Dialog
      open
      onClose={handleSafeClose}
      title={isPassword ? `重置密码：${user.username}` : `重置两步验证：${user.username}`}
      maxWidth={440}
      closeOnOverlayClick={!submitting}
      footer={
        <>
          <Button variant="secondary" onClick={handleSafeClose} disabled={submitting}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={submitting}
            onClick={() => void handleConfirm()}
          >
            {isPassword ? '重置密码' : '重置两步验证'}
          </Button>
        </>
      }
    >
      <p className={styles.desc}>
        {isPassword
          ? '重置后会生成一个新的临时密码，对方下次登录必须改掉它。'
          : '重置后，这个用户的两步验证会关闭；如果系统要求两步验证，对方下次登录需要重新开启。'}
      </p>
    </Dialog>
  );
}
