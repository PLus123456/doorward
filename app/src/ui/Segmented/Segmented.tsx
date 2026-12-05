import styles from './Segmented.module.css';

export interface SegmentedOption<T> {
  value: T;
  label: string;
  disabled?: boolean;
}

export interface SegmentedProps<T> {
  ariaLabel: string;
  value: T;
  onChange: (value: T) => void;
  options: SegmentedOption<T>[];
  className?: string;
}

/** 按钮型分段选择器 */
export function Segmented<T extends string | number = string>({
  ariaLabel,
  value,
  onChange,
  options,
  className,
}: SegmentedProps<T>) {
  const classes = className ? `${styles.group} ${className}` : styles.group;

  return (
    <div role="group" aria-label={ariaLabel} className={classes}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            aria-pressed={active}
            disabled={opt.disabled}
            className={active ? `${styles.option} ${styles.active}` : styles.option}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
