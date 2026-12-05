import type { ReactNode } from 'react';
import styles from './KVList.module.css';

export type KVTone = 'default' | 'orange' | 'red' | 'green';

export interface KVItem {
  key?: string;
  label: string;
  value: ReactNode;
  mono?: boolean;
  tone?: KVTone;
}

export interface KVListProps {
  items: KVItem[];
  columns?: 1 | 2;
  className?: string;
}

const TONE_CLASS: Record<KVTone, string> = {
  default: '',
  orange: styles.toneOrange,
  red: styles.toneRed,
  green: styles.toneGreen,
};

export function KVList({ items, columns = 1, className }: KVListProps) {
  return (
    <dl
      className={[
        styles.list,
        columns === 2 ? styles.cols2 : styles.cols1,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {items.map((item, index) => (
        <div key={item.key ?? `${item.label}-${index}`} className={styles.row}>
          <dt className={styles.label}>{item.label}</dt>
          <dd
            className={[
              styles.value,
              item.mono ? styles.mono : '',
              TONE_CLASS[item.tone ?? 'default'],
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
