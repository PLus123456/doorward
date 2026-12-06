import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { User } from '@contract';
import { getApi } from '../../api';
import { isApiError, isReauthCancelledError } from '../../api/client';
import { Button, Dialog, Field, useToast } from '../../ui';
import styles from './DeleteUserDialog.module.css';

export interface DeleteUserDialogProps {
  open: boolean;
  onClose: () => void;
  user: User | null;
}

/** 删除用户二次确认弹窗：要求输入完整用户名后才可提交 */
export function DeleteUserDialog({ open, onClose, user }: DeleteUserDialogProps) {
  const queryClient = useQueryClient();
  const toast = useToast();

  const [confirmUsername, setConfirmUsername] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // 打开或切换目标用户时清空输入与提交状态
  useEffect(() => {
    if (open) {
      setConfirmUsername('');
      setSubmitting(false);
    }
  }, [open, user?.id]);

  if (!user) {
    return null;
  }

  const matched = confirmUsername === user.username;

  function handleSafeClose() {
    if (!submitting) {
      onClose();
    }
  }

  async function handleDelete() {
    if (!user || confirmUsername !== user.username || submitting) {
      return;
    }

    setSubmitting(true);
    try {
      await getApi().deleteUser(user.id);
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      toast.show({ message: '用户已删除', tone: 'success' });
      setSubmitting(false);
      onClose();
    } catch (err) {
      setSubmitting(false);
      if (isReauthCancelledError(err)) return;
      const message = isApiError(err)
        ? err.message
        : err instanceof Error && err.message
          ? err.message
          : '删除用户失败，请稍后重试';
      toast.show({ message, tone: 'error' });
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void handleDelete();
  }

  const footer = (
    <>
      <Button variant="secondary" onClick={handleSafeClose} disabled={submitting}>
        取消
      </Button>
      <Button
        variant="danger"
        disabled={!matched}
        loading={submitting}
        onClick={() => void handleDelete()}
      >
        删除用户
      </Button>
    </>
  );

  return (
    <Dialog
      open={open}
      onClose={handleSafeClose}
      title={`删除用户：${user.username}`}
      maxWidth={440}
      closeOnOverlayClick={!submitting}
      footer={footer}
    >
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <p className={styles.desc}>
          删除后该账号将无法登录，且不可恢复。请输入用户名确认。
        </p>
        <Field
          label="输入用户名"
          mono
          value={confirmUsername}
          onChange={(e) => setConfirmUsername(e.target.value)}
          placeholder={user.username}
          autoComplete="off"
          disabled={submitting}
        />
      </form>
    </Dialog>
  );
}
