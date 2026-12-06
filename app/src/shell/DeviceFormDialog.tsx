import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import type { Device, DeviceInput } from '@contract';
import { getApi } from '../api';
import { isApiError, isReauthCancelledError } from '../api/client';
import { Button, Dialog, Field, Switch, useToast } from '../ui';
import { DEVICES_QUERY_KEY, deviceDetailQueryKey } from './devices';
import styles from './DeviceFormDialog.module.css';

export interface DeviceFormDialogProps {
  open: boolean;
  onClose: () => void;
  device?: Device;
}

type FormFieldName = 'name' | 'note' | 'host' | 'port' | 'amtUser' | 'amtPassword';
type FieldErrors = Partial<Record<FormFieldName, string>>;

const KNOWN_FIELDS = new Set<FormFieldName>([
  'name',
  'note',
  'host',
  'port',
  'amtUser',
  'amtPassword',
]);

/** 添加 / 编辑设备弹窗（管理员） */
export function DeviceFormDialog({ open, onClose, device }: DeviceFormDialogProps) {
  const isEdit = Boolean(device);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();

  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('16992');
  const [tls, setTls] = useState(false);
  const [amtUser, setAmtUser] = useState('admin');
  const [amtPassword, setAmtPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // 每次打开弹窗时按传入的 device 重置表单（编辑态密码框永远为空）
  useEffect(() => {
    if (!open) return;
    setName(device ? device.name : '');
    setNote(device ? device.note : '');
    setHost(device ? device.host : '');
    setPort(device ? String(device.port) : '16992');
    setTls(device ? device.tls : false);
    setAmtUser(device ? device.amtUser : 'admin');
    setAmtPassword('');
    setFieldErrors({});
    setFormError(null);
    setSubmitting(false);
  }, [open, device]);

  function clearFieldError(field: FormFieldName) {
    setFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  function handleTlsChange(nextTls: boolean) {
    setTls(nextTls);
    setPort((prev) => {
      const trimmed = prev.trim();
      if (trimmed === '' || trimmed === '16992' || trimmed === '16993') {
        return nextTls ? '16993' : '16992';
      }
      return prev;
    });
    clearFieldError('port');
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;

    setFormError(null);
    const nextErrors: FieldErrors = {};

    if (!name.trim()) {
      nextErrors.name = '请填写名称。';
    }
    if (!host.trim()) {
      nextErrors.host = '请填写 AMT 地址。';
    }

    const trimmedPort = port.trim();
    const parsedPort = Number(trimmedPort);
    if (
      !/^\d+$/.test(trimmedPort) ||
      !Number.isInteger(parsedPort) ||
      parsedPort < 1 ||
      parsedPort > 65535
    ) {
      nextErrors.port = '端口应为 1 到 65535 的整数。';
    }

    if (!isEdit && amtPassword === '') {
      nextErrors.amtPassword = '请填写 AMT 密码。';
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      return;
    }

    setFieldErrors({});
    setSubmitting(true);

    try {
      if (isEdit && device) {
        const payload: Partial<DeviceInput> = {
          name: name.trim(),
          note: note.trim(),
          host: host.trim(),
          port: parsedPort,
          tls,
          amtUser: amtUser.trim(),
        };
        if (amtPassword !== '') {
          payload.amtPassword = amtPassword;
        }

        await getApi().updateDevice(device.id, payload);
        void queryClient.invalidateQueries({ queryKey: DEVICES_QUERY_KEY });
        void queryClient.invalidateQueries({
          queryKey: deviceDetailQueryKey(device.id),
        });
        toast.show({ message: '已保存。', tone: 'success' });
        setSubmitting(false);
        onClose();
        return;
      }

      const created = await getApi().createDevice({
        name: name.trim(),
        note: note.trim(),
        host: host.trim(),
        port: parsedPort,
        tls,
        amtUser: amtUser.trim(),
        amtPassword,
      });

      void queryClient.invalidateQueries({ queryKey: DEVICES_QUERY_KEY });
      setSubmitting(false);
      onClose();
      void navigate(`/devices/${encodeURIComponent(created.id)}/overview`);

      try {
        const result = await getApi().testDevice(created.id);
        toast.show({
          message: result.message,
          tone: result.ok ? 'success' : 'error',
        });
      } catch (testErr) {
        const message = isApiError(testErr)
          ? testErr.message
          : testErr instanceof Error && testErr.message
            ? testErr.message
            : '连接测试失败。';
        toast.show({ message, tone: 'error' });
      }
    } catch (err) {
      setSubmitting(false);
      if (isReauthCancelledError(err)) {
        return;
      }
      if (isApiError(err)) {
        if (err.error === 'host_not_allowed') {
          setFieldErrors({ host: err.message });
          return;
        }
        if (err.error === 'validation' && err.fields) {
          const mapped: FieldErrors = {};
          const unmapped: string[] = [];
          for (const [key, msg] of Object.entries(err.fields)) {
            if (KNOWN_FIELDS.has(key as FormFieldName)) {
              mapped[key as FormFieldName] = msg;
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
        err instanceof Error && err.message ? err.message : '保存失败，请稍后再试。',
      );
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={isEdit ? '编辑设备' : '添加设备'}
      maxWidth={520}
    >
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <Field
          label="名称"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            clearFieldError('name');
          }}
          placeholder="例如：办公室的工作站"
          error={fieldErrors.name}
          required
        />

        <Field
          label="备注"
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
            clearFieldError('note');
          }}
          hint="可以不填"
          error={fieldErrors.note}
        />

        <div className={styles.hostPortRow}>
          <Field
            label="AMT 地址"
            mono
            value={host}
            onChange={(e) => {
              setHost(e.target.value);
              clearFieldError('host');
            }}
            placeholder="198.51.100.x"
            hint="只能填配置文件允许的地址。"
            error={fieldErrors.host}
            required
          />

          <Field
            label="端口"
            mono
            inputMode="numeric"
            value={port}
            onChange={(e) => {
              setPort(e.target.value);
              clearFieldError('port');
            }}
            error={fieldErrors.port}
          />
        </div>

        <Switch
          label="到设备这一段用 TLS"
          checked={tls}
          onChange={handleTlsChange}
        />

        <div className={styles.authRow}>
          <Field
            label="AMT 用户名"
            value={amtUser}
            onChange={(e) => {
              setAmtUser(e.target.value);
              clearFieldError('amtUser');
            }}
            error={fieldErrors.amtUser}
          />

          <Field
            label="AMT 密码"
            type="password"
            autoComplete="new-password"
            value={amtPassword}
            onChange={(e) => {
              setAmtPassword(e.target.value);
              clearFieldError('amtPassword');
            }}
            placeholder={isEdit ? '不填就不改' : undefined}
            hint="存在跳板机上，加密保存，之后任何地方都看不到。"
            error={fieldErrors.amtPassword}
            required={!isEdit}
          />
        </div>

        {formError ? (
          <div role="alert" className={styles.alert}>
            {formError}
          </div>
        ) : null}

        <div className={styles.actions}>
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button type="submit" variant="primary" loading={submitting}>
            {isEdit ? '保存' : '添加'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
