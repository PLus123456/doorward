import { useEffect, useState } from 'react';
import type { Device, PowerAction } from '@contract';
import { getPowerActionMeta } from '../lib/power';
import { sessionKindLabel } from '../lib/words';
import { Button, Dialog } from '../ui';
import { usePowerAction } from './usePowerAction';
import styles from './PowerConfirmDialog.module.css';

export interface PowerConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  device: Pick<Device, 'id' | 'name' | 'reachable' | 'power' | 'activeSessions'> | null;
  action: PowerAction | null;
}

/** 电源动作确认弹窗（支持一般确认与危险操作二次勾选） */
export function PowerConfirmDialog({
  open,
  onClose,
  device,
  action,
}: PowerConfirmDialogProps) {
  const { executePower } = usePowerAction();
  const [acknowledged, setAcknowledged] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setAcknowledged(false);
      setSubmitting(false);
    }
  }, [open, device?.id, action]);

  if (!device || !action) {
    return null;
  }

  const meta = getPowerActionMeta(action);

  async function handleConfirm() {
    if (!device || !action || submitting) return;
    if (meta.danger && !acknowledged) return;
    setSubmitting(true);
    try {
      const ok = await executePower(device, action);
      if (ok) {
        onClose();
      }
    } finally {
      setSubmitting(false);
    }
  }

  const footer = (
    <>
      <Button variant="secondary" onClick={onClose} disabled={submitting}>
        取消
      </Button>
      {meta.danger ? (
        <Button
          variant="danger"
          disabled={!acknowledged}
          loading={submitting}
          onClick={() => void handleConfirm()}
        >
          {meta.label}
        </Button>
      ) : (
        <Button
          variant="primary"
          loading={submitting}
          onClick={() => void handleConfirm()}
        >
          确定
        </Button>
      )}
    </>
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`${meta.label}：${device.name}`}
      maxWidth={440}
      footer={footer}
    >
      {device.activeSessions.length > 0 ? (
        <div className={styles.warning}>
          {device.activeSessions.map((s) => (
            <p key={s.id} className={styles.warningLine}>
              {`${s.user} 正在用${sessionKindLabel(s.kind)}。`}
            </p>
          ))}
        </div>
      ) : null}

      {meta.danger ? (
        <>
          <p className={styles.dangerText}>
            设备会立即断电或重启，未保存的数据将会丢失。
          </p>
          <label className={styles.ackRow}>
            <input
              type="checkbox"
              className={styles.ackBox}
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />
            我了解风险，确认执行
          </label>
        </>
      ) : null}
    </Dialog>
  );
}
