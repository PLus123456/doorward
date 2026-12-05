import { useEffect, useId, useRef, useState } from 'react';
import { Button, Dialog } from '../../ui';
import styles from './MountMediaDialog.module.css';

export interface MountMediaDialogProps {
  open: boolean;
  onClose: () => void;
  onMount: (files: { cdrom?: File; floppy?: File }) => void;
}

/** 挂载镜像弹窗（选择光盘或软盘镜像文件） */
export function MountMediaDialog({
  open,
  onClose,
  onMount,
}: MountMediaDialogProps) {
  const cdromId = useId();
  const floppyId = useId();
  const cdromInputRef = useRef<HTMLInputElement>(null);
  const floppyInputRef = useRef<HTMLInputElement>(null);

  const [cdrom, setCdrom] = useState<File | undefined>(undefined);
  const [floppy, setFloppy] = useState<File | undefined>(undefined);

  useEffect(() => {
    if (!open) {
      setCdrom(undefined);
      setFloppy(undefined);
      if (cdromInputRef.current) cdromInputRef.current.value = '';
      if (floppyInputRef.current) floppyInputRef.current.value = '';
    }
  }, [open]);

  function handleMount() {
    if (!cdrom && !floppy) return;
    onMount({ cdrom, floppy });
    onClose();
  }

  const footer = (
    <>
      <Button variant="secondary" onClick={onClose}>
        取消
      </Button>
      <Button
        variant="primary"
        disabled={!cdrom && !floppy}
        onClick={handleMount}
      >
        挂载
      </Button>
    </>
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="挂载镜像"
      maxWidth={480}
      footer={footer}
    >
      <div className={styles.form}>
        <div className={styles.field}>
          <label htmlFor={cdromId} className={styles.label}>
            光盘镜像（.iso）
          </label>
          <input
            ref={cdromInputRef}
            id={cdromId}
            type="file"
            accept=".iso"
            className={styles.fileInput}
            onChange={(e) => setCdrom(e.target.files?.[0])}
          />
        </div>

        <div className={styles.field}>
          <label htmlFor={floppyId} className={styles.label}>
            软盘镜像（.img）
          </label>
          <input
            ref={floppyInputRef}
            id={floppyId}
            type="file"
            accept=".img"
            className={styles.fileInput}
            onChange={(e) => setFloppy(e.target.files?.[0])}
          />
        </div>

        <p className={styles.note}>
          镜像文件留在这台电脑上，对面读到哪里传到哪里，速度不快。离开远程桌面页面，镜像就卸载了。
        </p>
      </div>
    </Dialog>
  );
}
