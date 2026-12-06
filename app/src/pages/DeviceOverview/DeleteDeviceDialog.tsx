import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import type { Device } from '@contract';
import { getApi } from '../../api';
import { isApiError, isReauthCancelledError } from '../../api/client';
import { clearLastDevice, getLastDevice } from '../../lib/lastDevice';
import { DEVICES_QUERY_KEY, deviceDetailQueryKey } from '../../shell/devices';
import { Button, Dialog, Field, useToast } from '../../ui';
import styles from './DeleteDeviceDialog.module.css';

export interface DeleteDeviceDialogProps {
  open: boolean;
  onClose: () => void;
  device: Device | null;
}

/** 删除设备二次确认弹窗：要求输入完整设备名后才可提交 */
export function DeleteDeviceDialog({ open, onClose, device }: DeleteDeviceDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();

  const [confirmName, setConfirmName] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // 每次打开或切换设备时清空确认输入与提交状态
  useEffect(() => {
    if (open) {
      setConfirmName('');
      setSubmitting(false);
    }
  }, [open, device?.id]);

  if (!device) {
    return null;
  }

  const nameMatched = confirmName === device.name;

  function handleSafeClose() {
    if (!submitting) {
      onClose();
    }
  }

  async function handleDelete() {
    if (!device || confirmName !== device.name || submitting) {
      return;
    }

    setSubmitting(true);
    try {
      await getApi().deleteDevice(device.id);
      queryClient.setQueryData<Device[]>(DEVICES_QUERY_KEY, (prev) =>
        prev ? prev.filter((item) => item.id !== device.id) : prev,
      );
      if (getLastDevice() === device.id) {
        clearLastDevice();
      }
      queryClient.removeQueries({ queryKey: deviceDetailQueryKey(device.id) });
      try {
        await queryClient.refetchQueries({ queryKey: DEVICES_QUERY_KEY });
      } catch {
        /* 刷新失败仍保留已过滤缓存 */
      }
      toast.show({ message: '设备已删除', tone: 'success' });
      setSubmitting(false);
      onClose();
      void navigate('/devices', { replace: true });
    } catch (err) {
      setSubmitting(false);
      if (isReauthCancelledError(err)) {
        return;
      }
      const message = isApiError(err)
        ? err.message
        : err instanceof Error && err.message
          ? err.message
          : '删除设备失败，请稍后重试';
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
        disabled={!nameMatched}
        loading={submitting}
        onClick={() => void handleDelete()}
      >
        删除设备
      </Button>
    </>
  );

  return (
    <Dialog
      open={open}
      onClose={handleSafeClose}
      title={`删除设备：${device.name}`}
      maxWidth={440}
      closeOnOverlayClick={!submitting}
      footer={footer}
    >
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <p className={styles.desc}>
          删除后将清除该设备的连接配置与已存 AMT 密码，且无法恢复。请输入设备名称确认。
        </p>
        <Field
          label="输入设备名称确认"
          value={confirmName}
          onChange={(e) => setConfirmName(e.target.value)}
          placeholder={device.name}
          autoComplete="off"
          disabled={submitting}
        />
      </form>
    </Dialog>
  );
}
