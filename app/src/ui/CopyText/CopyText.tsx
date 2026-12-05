import { useEffect, useRef, useState } from 'react';
import { Button } from '../Button';
import styles from './CopyText.module.css';

export interface CopyTextProps {
  text: string;
  wrap?: boolean;
  className?: string;
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 不可用或权限受限时回退到隐藏 textarea
    }
  }

  if (typeof document.execCommand !== 'function') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return copied;
}

/** 等宽文字展示 + 一键复制按钮 */
export function CopyText({ text, wrap = true, className }: CopyTextProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function handleCopy() {
    const ok = await copyToClipboard(text);
    if (!ok) return;

    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 2000);
  }

  return (
    <div className={className ? `${styles.root} ${className}` : styles.root}>
      <code className={`${styles.text} ${wrap ? styles.wrap : styles.nowrap}`}>
        {text}
      </code>
      <Button
        variant="secondary"
        icon={copied ? 'check' : 'copy'}
        className={styles.action}
        onClick={handleCopy}
      >
        {copied ? '已复制' : '复制'}
      </Button>
    </div>
  );
}
