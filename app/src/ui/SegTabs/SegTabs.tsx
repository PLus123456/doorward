import { Link } from 'react-router-dom';
import styles from './SegTabs.module.css';

export interface SegTabItem {
  key: string;
  label: string;
  to: string;
  active: boolean;
}

export interface SegTabsProps {
  ariaLabel: string;
  items: SegTabItem[];
  className?: string;
}

/** 路由型分段标签 */
export function SegTabs({ ariaLabel, items, className }: SegTabsProps) {
  const classes = className ? `${styles.tabs} ${className}` : styles.tabs;

  return (
    <nav aria-label={ariaLabel} className={classes}>
      {items.map((item) => (
        <Link
          key={item.key}
          to={item.to}
          aria-current={item.active ? 'page' : undefined}
          className={item.active ? `${styles.tab} ${styles.active}` : styles.tab}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
