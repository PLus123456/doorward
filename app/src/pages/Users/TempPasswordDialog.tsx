import { Button, CopyText, Dialog } from '../../ui';
import styles from './TempPasswordDialog.module.css';

export interface TempPasswordDialogProps {
  tempPassword: string | null;
  onClose: () => void;
}

/** 一次性临时密码弹窗（新建用户和重置密码共用） */
export function TempPasswordDialog({ tempPassword, onClose }: TempPasswordDialogProps) {
  if (tempPassword === null) {
    return null;
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="临时密码"
      maxWidth={440}
      closeOnOverlayClick={false}
      footer={
        <Button variant="primary" onClick={onClose}>
          我记好了
        </Button>
      }
    >
      <p className={styles.warning} role="status">
        临时密码仅显示这一次，对方首次登录后必须修改。
      </p>
      <CopyText text={tempPassword} />
    </Dialog>
  );
}
