import type {
  AnchorHTMLAttributes,
  ButtonHTMLAttributes,
  MouseEvent,
  ReactNode,
  Ref,
} from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../Icon';
import type { IconName } from '../Icon';
import styles from './Button.module.css';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'danger-quiet' | 'ghost';

type CommonProps = {
  variant?: ButtonVariant;
  onDark?: boolean;
  active?: boolean;
  icon?: IconName;
  rightIcon?: IconName;
  loading?: boolean;
  fullWidth?: boolean;
  iconOnly?: boolean;
  to?: string;
  href?: string;
  download?: string | boolean;
  type?: 'button' | 'submit' | 'reset';
  disabled?: boolean;
  className?: string;
  children?: ReactNode;
  ref?: Ref<HTMLButtonElement> | Ref<HTMLAnchorElement>;
};

type ExtraButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  keyof CommonProps
>;

type ExtraAnchorProps = Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  keyof CommonProps
>;

export type ButtonProps = CommonProps & ExtraButtonProps & ExtraAnchorProps;

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary: styles.primary,
  secondary: styles.secondary,
  danger: styles.danger,
  'danger-quiet': styles.dangerQuiet,
  ghost: styles.ghost,
};

/** 通用按钮（支持渲染为 button、a 或路由 Link） */
export function Button({
  variant = 'secondary',
  onDark = false,
  active = false,
  icon,
  rightIcon,
  loading = false,
  fullWidth = false,
  iconOnly = false,
  to,
  href,
  download,
  type = 'button',
  disabled = false,
  className,
  children,
  ref,
  onClick,
  ...rest
}: ButtonProps) {
  const isDisabled = disabled || loading;

  const classes = [
    styles.button,
    onDark ? styles.onDark : styles.light,
    VARIANT_CLASS[variant],
    active ? styles.active : '',
    fullWidth ? styles.fullWidth : '',
    iconOnly ? styles.iconOnly : '',
    isDisabled ? styles.disabled : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const content = (
    <>
      {loading ? (
        <span className={styles.spinner} aria-hidden="true" />
      ) : icon ? (
        <Icon name={icon} />
      ) : null}
      {children}
      {rightIcon ? (
        <Icon
          name={rightIcon}
          className={rightIcon === 'chevron-down' ? styles.chevron : undefined}
        />
      ) : null}
    </>
  );

  const surfaceProps = onDark ? { 'data-surface': 'dark' as const } : {};

  if (to !== undefined) {
    const handleLinkClick = (e: MouseEvent<HTMLAnchorElement>) => {
      if (isDisabled) {
        e.preventDefault();
        return;
      }
      onClick?.(e as unknown as MouseEvent<HTMLButtonElement & HTMLAnchorElement>);
    };

    return (
      <Link
        {...(rest as ExtraAnchorProps)}
        {...surfaceProps}
        ref={ref as Ref<HTMLAnchorElement>}
        to={to}
        className={classes}
        aria-disabled={isDisabled || undefined}
        tabIndex={isDisabled ? -1 : rest.tabIndex}
        onClick={handleLinkClick}
      >
        {content}
      </Link>
    );
  }

  if (href !== undefined) {
    const handleAnchorClick = (e: MouseEvent<HTMLAnchorElement>) => {
      if (isDisabled) {
        e.preventDefault();
        return;
      }
      onClick?.(e as unknown as MouseEvent<HTMLButtonElement & HTMLAnchorElement>);
    };

    return (
      <a
        {...(rest as ExtraAnchorProps)}
        {...surfaceProps}
        ref={ref as Ref<HTMLAnchorElement>}
        href={isDisabled ? undefined : href}
        download={download}
        className={classes}
        aria-disabled={isDisabled || undefined}
        tabIndex={isDisabled ? -1 : rest.tabIndex}
        onClick={handleAnchorClick}
      >
        {content}
      </a>
    );
  }

  return (
    <button
      {...(rest as ExtraButtonProps)}
      {...surfaceProps}
      ref={ref as Ref<HTMLButtonElement>}
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      className={classes}
      onClick={onClick as ButtonHTMLAttributes<HTMLButtonElement>['onClick']}
    >
      {content}
    </button>
  );
}
