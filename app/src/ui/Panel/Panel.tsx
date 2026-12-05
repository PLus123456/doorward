import type { ReactNode } from 'react';
import styles from './Panel.module.css';

export interface PanelProps {
  title?: string;
  action?: ReactNode;
  noPadding?: boolean;
  className?: string;
  children: ReactNode;
}

/** 浅色工作区面板容器 */
export function Panel({
  title,
  action,
  noPadding = false,
  className,
  children,
}: PanelProps) {
  const classes = [
    styles.panel,
    noPadding ? styles.noPadding : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section className={classes}>
      {title !== undefined || action !== undefined ? (
        <div className={styles.header}>
          {title !== undefined ? <h2 className={styles.title}>{title}</h2> : <span />}
          {action}
        </div>
      ) : null}
      {children}
    </section>
  );
}
