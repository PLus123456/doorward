import type { KeyboardEvent, ReactNode } from 'react';
import styles from './Table.module.css';

export interface TableColumn<T> {
  key: string;
  header: ReactNode;
  width?: string;
  render: (row: T) => ReactNode;
  align?: 'left' | 'right';
}

export interface TableProps<T> {
  columns: TableColumn<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string;
  minWidth?: number;
  onRowClick?: (row: T) => void;
  ariaLabel?: string;
  className?: string;
}

function isInteractiveTarget(target: EventTarget | null, currentTarget: EventTarget): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const closest = target.closest('button, a, input, select, textarea');
  return closest !== null && closest !== currentTarget;
}

export function Table<T>({
  columns,
  rows,
  rowKey,
  minWidth,
  onRowClick,
  ariaLabel,
  className,
}: TableProps<T>) {
  const gridTemplateColumns = columns
    .map((col) => col.width ?? 'minmax(0, 1fr)')
    .join(' ');

  return (
    <section
      aria-label={ariaLabel}
      className={[styles.section, className].filter(Boolean).join(' ')}
    >
      <div
        className={styles.inner}
        style={minWidth !== undefined ? { minWidth } : undefined}
      >
        <div
          className={[
            styles.header,
            rows.length === 0 ? styles.headerEmpty : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ gridTemplateColumns }}
        >
          {columns.map((col) => (
            <span
              key={col.key}
              className={col.align === 'right' ? styles.cellRight : styles.cell}
            >
              {col.header}
            </span>
          ))}
        </div>

        {rows.map((row, index) => {
          const clickable = Boolean(onRowClick);

          const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
            if (!onRowClick) return;
            if (isInteractiveTarget(event.target, event.currentTarget)) return;
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onRowClick(row);
            }
          };

          return (
            <div
              key={rowKey(row, index)}
              role={clickable ? 'button' : undefined}
              tabIndex={clickable ? 0 : undefined}
              className={[
                styles.row,
                clickable ? styles.rowClickable : '',
              ]
                .filter(Boolean)
                .join(' ')}
              style={{ gridTemplateColumns }}
              onClick={
                onRowClick
                  ? (event) => {
                      if (isInteractiveTarget(event.target, event.currentTarget)) {
                        return;
                      }
                      onRowClick(row);
                    }
                  : undefined
              }
              onKeyDown={clickable ? handleKeyDown : undefined}
            >
              {columns.map((col) => (
                <span
                  key={col.key}
                  className={
                    col.align === 'right' ? styles.cellRight : styles.cell
                  }
                >
                  {col.render(row)}
                </span>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}
