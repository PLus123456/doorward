import { useId } from 'react';
import styles from './Switch.module.css';

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  id?: string;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
}

/** 开关控件 */
export function Switch({
  checked,
  onChange,
  label,
  id,
  disabled = false,
  className,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
}: SwitchProps) {
  const autoId = useId();
  const switchId = id ?? autoId;
  const labelId = label ? `${switchId}-label` : undefined;

  const trackClass = checked
    ? `${styles.track} ${styles.trackChecked}`
    : styles.track;

  const button = (
    <span className={label ? styles.hitArea : className ? `${styles.hitArea} ${className}` : styles.hitArea}>
      <button
        id={switchId}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy ?? labelId}
        disabled={disabled}
        className={trackClass}
        onClick={() => onChange(!checked)}
      >
        <span className={styles.thumb} aria-hidden="true" />
      </button>
    </span>
  );

  if (!label) {
    return button;
  }

  return (
    <div className={className ? `${styles.row} ${className}` : styles.row}>
      <label
        id={labelId}
        htmlFor={switchId}
        className={disabled ? `${styles.label} ${styles.labelDisabled}` : styles.label}
      >
        {label}
      </label>
      {button}
    </div>
  );
}
