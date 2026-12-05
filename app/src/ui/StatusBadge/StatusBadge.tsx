import type { ReactNode } from 'react';
import styles from './StatusBadge.module.css';

export type BadgeTone = 'green' | 'accent' | 'orange' | 'red' | 'idle';

export interface StatusBadgeProps {
  tone: BadgeTone;
  children: ReactNode;
  onDark?: boolean;
  className?: string;
}

/** 圆点加文字的状态徽标 */
export function StatusBadge({
  tone,
  children,
  onDark = false,
  className,
}: StatusBadgeProps) {
  const classes = [
    styles.badge,
    onDark ? styles.onDark : styles.light,
    styles[tone],
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={classes}>
      <span className={styles.dot} aria-hidden="true" />
      {children}
    </span>
  );
}
