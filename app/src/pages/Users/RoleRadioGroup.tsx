import { useId } from 'react';
import type { Role } from '@contract';
import styles from './RoleRadioGroup.module.css';

interface RoleOption {
  value: Role;
  label: string;
  desc: string;
}

const ROLE_OPTIONS: RoleOption[] = [
  { value: 'admin', label: '管理员', desc: '拥有全部管理权限' },
  { value: 'operator', label: '操作员', desc: '可使用远程桌面、串口与电源' },
  { value: 'viewer', label: '只读', desc: '仅可查看状态与日志' },
];

export interface RoleRadioGroupProps {
  value: Role;
  onChange: (role: Role) => void;
  disabled?: boolean;
  error?: string;
}

/** 用户角色单选组（带各角色说明） */
export function RoleRadioGroup({
  value,
  onChange,
  disabled = false,
  error,
}: RoleRadioGroupProps) {
  const groupName = useId();
  const errorId = `${groupName}-error`;

  return (
    <fieldset
      className={styles.fieldset}
      disabled={disabled}
      aria-describedby={error ? errorId : undefined}
    >
      <legend className={styles.legend}>角色</legend>
      <div className={styles.list}>
        {ROLE_OPTIONS.map((opt) => {
          const checked = value === opt.value;
          return (
            <label
              key={opt.value}
              className={[styles.option, checked ? styles.optionChecked : '']
                .filter(Boolean)
                .join(' ')}
            >
              <input
                type="radio"
                name={groupName}
                value={opt.value}
                checked={checked}
                onChange={() => onChange(opt.value)}
                className={styles.radio}
              />
              <span className={styles.text}>
                <span className={styles.title}>{opt.label}</span>
                <span className={styles.desc}>{opt.desc}</span>
              </span>
            </label>
          );
        })}
      </div>
      {error ? (
        <span id={errorId} className={styles.error}>
          {error}
        </span>
      ) : null}
    </fieldset>
  );
}
