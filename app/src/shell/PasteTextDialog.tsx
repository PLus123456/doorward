import { useEffect, useState } from 'react';
import { Button, Dialog, Field } from '../ui';

export interface PasteTextDialogProps {
  open: boolean;
  onClose: () => void;
  onSend: (text: string) => void;
}

/** 粘贴文字弹窗（远程桌面与串口终端共用） */
export function PasteTextDialog({
  open,
  onClose,
  onSend,
}: PasteTextDialogProps) {
  const [text, setText] = useState('');

  useEffect(() => {
    if (!open) {
      setText('');
    }
  }, [open]);

  function handleClose() {
    setText('');
    onClose();
  }

  function handleSend() {
    if (text.length === 0) return;
    onSend(text);
    setText('');
    onClose();
  }

  const footer = (
    <>
      <Button variant="secondary" onClick={handleClose}>
        取消
      </Button>
      <Button
        variant="primary"
        disabled={text.length === 0}
        onClick={handleSend}
      >
        发送
      </Button>
    </>
  );

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      title="粘贴文字"
      maxWidth={480}
      footer={footer}
    >
      <Field
        as="textarea"
        label="要发送的文字"
        hint="会当作键盘一个字一个字敲过去，只支持英文字符。"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
    </Dialog>
  );
}
