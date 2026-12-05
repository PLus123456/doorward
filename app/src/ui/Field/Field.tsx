import { useId } from 'react';
import type {
  InputHTMLAttributes,
  ReactNode,
  Ref,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react';
import styles from './Field.module.css';

export type FieldInputType = 'text' | 'password' | 'number' | 'url';

interface FieldBaseProps {
  label: string;
  hint?: string;
  error?: string;
  mono?: boolean;
  id?: string;
  className?: string;
}

export type InputFieldProps = FieldBaseProps & {
  as?: 'input';
  type?: FieldInputType;
  ref?: Ref<HTMLInputElement>;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'id' | 'className'>;

export type SelectFieldProps = FieldBaseProps & {
  as: 'select';
  children: ReactNode;
  ref?: Ref<HTMLSelectElement>;
} & Omit<SelectHTMLAttributes<HTMLSelectElement>, 'id' | 'className'>;

export type TextareaFieldProps = FieldBaseProps & {
  as: 'textarea';
  ref?: Ref<HTMLTextAreaElement>;
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'id' | 'className'>;

export type FieldProps = InputFieldProps | SelectFieldProps | TextareaFieldProps;

/** 表单字段（标签 + 输入控件 + 说明 + 错误提示） */
export function Field(props: FieldProps) {
  const autoId = useId();
  const controlId = props.id ?? autoId;
  const hintId = `${controlId}-hint`;
  const errorId = `${controlId}-error`;

  const describedBy =
    [props.hint ? hintId : null, props.error ? errorId : null]
      .filter(Boolean)
      .join(' ') || undefined;

  const controlClass = [
    styles.control,
    props.as === 'textarea' ? styles.textarea : '',
    props.mono ? styles.mono : '',
    props.error ? styles.controlError : '',
  ]
    .filter(Boolean)
    .join(' ');

  const fieldClass = props.className ? `${styles.field} ${props.className}` : styles.field;

  function renderControl() {
    if (props.as === 'select') {
      const {
        as: _as,
        label: _label,
        hint: _hint,
        error,
        mono: _mono,
        id: _id,
        className: _className,
        children,
        ref,
        ...selectRest
      } = props;
      return (
        <select
          {...selectRest}
          ref={ref}
          id={controlId}
          className={controlClass}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
        >
          {children}
        </select>
      );
    }

    if (props.as === 'textarea') {
      const {
        as: _as,
        label: _label,
        hint: _hint,
        error,
        mono: _mono,
        id: _id,
        className: _className,
        ref,
        ...textareaRest
      } = props;
      return (
        <textarea
          {...textareaRest}
          ref={ref}
          id={controlId}
          className={controlClass}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
        />
      );
    }

    const {
      as: _as,
      label: _label,
      hint: _hint,
      error,
      mono: _mono,
      id: _id,
      className: _className,
      type = 'text',
      ref,
      ...inputRest
    } = props;
    return (
      <input
        {...inputRest}
        ref={ref}
        id={controlId}
        type={type}
        className={controlClass}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
      />
    );
  }

  return (
    <div className={fieldClass}>
      <label htmlFor={controlId} className={styles.label}>
        {props.label}
      </label>
      {renderControl()}
      {props.hint ? (
        <span id={hintId} className={styles.hint}>
          {props.hint}
        </span>
      ) : null}
      {props.error ? (
        <span id={errorId} className={styles.error}>
          {props.error}
        </span>
      ) : null}
    </div>
  );
}
