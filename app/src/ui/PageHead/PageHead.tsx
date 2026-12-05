import type { ReactNode } from 'react';
import styles from './PageHead.module.css';

export interface PageHeadProps {
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

/** 全局页面的页头 */
export function PageHead({
  title,
  description,
  action,
  className,
}: PageHeadProps) {
  const classes = className ? `${styles.head} ${className}` : styles.head;

  return (
    <div className={classes}>
      <div className={styles.text}>
        <h1 className={styles.title}>{title}</h1>
        {description ? <p className={styles.description}>{description}</p> : null}
      </div>
      {action}
    </div>
  );
}
