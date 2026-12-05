import styles from './Skeleton.module.css';

export interface SkeletonProps {
  width?: string | number;
  height?: string | number;
  radius?: string;
  lines?: number;
  className?: string;
}

function formatDim(value: string | number | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  return typeof value === 'number' ? `${value}px` : value;
}

export function Skeleton({
  width,
  height,
  radius,
  lines = 1,
  className,
}: SkeletonProps) {
  const resolvedHeight = formatDim(height, '16px');
  const resolvedRadius = radius ?? 'var(--r-tab)';

  if (lines <= 1) {
    return (
      <span
        aria-hidden="true"
        className={[styles.block, className].filter(Boolean).join(' ')}
        style={{
          width: formatDim(width, '100%'),
          height: resolvedHeight,
          borderRadius: resolvedRadius,
        }}
      />
    );
  }

  return (
    <div
      aria-hidden="true"
      className={[styles.lines, className].filter(Boolean).join(' ')}
    >
      {Array.from({ length: lines }, (_, index) => {
        const isLast = index === lines - 1;
        const lineWidth =
          width !== undefined
            ? formatDim(width, '100%')
            : isLast
              ? '68%'
              : '100%';
        return (
          <span
            key={index}
            className={styles.block}
            style={{
              width: lineWidth,
              height: resolvedHeight,
              borderRadius: resolvedRadius,
            }}
          />
        );
      })}
    </div>
  );
}
