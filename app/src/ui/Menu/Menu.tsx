import { useCallback, useEffect, useRef, useState } from 'react';
import type { ComponentProps, KeyboardEventHandler, ReactNode, RefObject } from 'react';
import { Button } from '../Button';
import { Icon } from '../Icon';
import styles from './Menu.module.css';

export type MenuItem =
  | { type: 'separator'; key: string }
  | {
      type?: 'item';
      key: string;
      label: string;
      hint?: string;
      danger?: boolean;
      disabled?: boolean;
      disabledReason?: string;
      active?: boolean;
      onSelect: () => void;
    };

export interface MenuTriggerRenderProps {
  open: boolean;
  toggle: () => void;
  ref: RefObject<HTMLButtonElement | null>;
  onKeyDown: KeyboardEventHandler<HTMLButtonElement>;
}

export type MenuTriggerProps = Omit<
  ComponentProps<typeof Button>,
  'children' | 'onClick'
>;

export interface MenuProps {
  trigger?: (props: MenuTriggerRenderProps) => ReactNode;
  label?: string;
  triggerProps?: MenuTriggerProps;
  items: MenuItem[];
  align?: 'left' | 'right';
  direction?: 'down' | 'up';
  width?: number;
  header?: string;
  loading?: boolean;
  ariaLabel?: string;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

export function Menu({
  trigger,
  label,
  triggerProps,
  items,
  align = 'right',
  direction = 'down',
  width = 240,
  header,
  loading = false,
  ariaLabel,
  onOpenChange,
  className,
}: MenuProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const triggerSlotRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<'first' | 'last'>('first');

  const setMenuOpen = useCallback(
    (next: boolean) => {
      setOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );

  const focusTrigger = useCallback(() => {
    const btn =
      triggerRef.current ?? triggerSlotRef.current?.querySelector('button');
    btn?.focus();
  }, []);

  const closeMenu = useCallback(
    (restoreFocus: boolean) => {
      setMenuOpen(false);
      if (restoreFocus) {
        focusTrigger();
      }
    },
    [focusTrigger, setMenuOpen],
  );

  const toggle = useCallback(() => {
    pendingFocusRef.current = 'first';
    setMenuOpen(!open);
  }, [open, setMenuOpen]);

  // 点击菜单外部区域关闭菜单（使用 mousedown，不监听键盘）
  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (
        wrapRef.current &&
        event.target instanceof Node &&
        !wrapRef.current.contains(event.target)
      ) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [open, setMenuOpen]);

  // 打开菜单后把焦点移到目标可选项（若无则移到菜单容器本身，确保 Esc 总能生效）
  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (!menu) return;
    const enabledItems = Array.from(
      menu.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])',
      ),
    );
    if (enabledItems.length === 0) {
      menu.focus();
      return;
    }
    const target =
      pendingFocusRef.current === 'last'
        ? enabledItems[enabledItems.length - 1]
        : enabledItems[0];
    target.focus();
  }, [open, loading]);

  const handleTriggerKeyDown: KeyboardEventHandler<HTMLElement> = (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      pendingFocusRef.current = 'first';
      if (!open) setMenuOpen(true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      pendingFocusRef.current = 'last';
      if (!open) setMenuOpen(true);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      closeMenu(true);
    }
  };

  const handleMenuKeyDown: KeyboardEventHandler<HTMLDivElement> = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }

    if (event.key === 'Tab') {
      closeMenu(false);
      return;
    }

    const menu = menuRef.current;
    if (!menu) return;
    const enabledItems = Array.from(
      menu.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])',
      ),
    );
    if (enabledItems.length === 0) return;

    const currentIndex = enabledItems.findIndex(
      (el) => el === document.activeElement,
    );

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const nextIndex =
        currentIndex < 0 ? 0 : (currentIndex + 1) % enabledItems.length;
      enabledItems[nextIndex].focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prevIndex =
        currentIndex < 0
          ? enabledItems.length - 1
          : (currentIndex - 1 + enabledItems.length) % enabledItems.length;
      enabledItems[prevIndex].focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      enabledItems[0].focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      enabledItems[enabledItems.length - 1].focus();
    }
  };

  const menuClass = [
    styles.menu,
    align === 'left' ? styles.alignLeft : styles.alignRight,
    direction === 'up' ? styles.dirUp : styles.dirDown,
  ].join(' ');

  return (
    <div
      ref={wrapRef}
      className={[styles.wrap, className].filter(Boolean).join(' ')}
    >
      {trigger ? (
        trigger({
          open,
          toggle,
          ref: triggerRef,
          onKeyDown: handleTriggerKeyDown as KeyboardEventHandler<HTMLButtonElement>,
        })
      ) : (
        <div ref={triggerSlotRef} onKeyDown={handleTriggerKeyDown}>
          <Button
            variant="secondary"
            rightIcon="chevron-down"
            aria-haspopup="menu"
            aria-expanded={open}
            {...triggerProps}
            onClick={toggle}
          >
            {label}
          </Button>
        </div>
      )}

      {open && (
        <div
          ref={menuRef}
          role="menu"
          tabIndex={-1}
          aria-label={ariaLabel ?? label}
          className={menuClass}
          style={{ width }}
          onKeyDown={handleMenuKeyDown}
        >
          {header && <div className={styles.header}>{header}</div>}

          {loading ? (
            <div className={styles.loading} aria-label="加载中">
              <span className={styles.spinner} aria-hidden="true" />
            </div>
          ) : (
            items.map((item) => {
              if (item.type === 'separator') {
                return (
                  <div
                    key={item.key}
                    role="separator"
                    className={styles.separator}
                  />
                );
              }

              const rightText =
                item.disabled && item.disabledReason
                  ? item.disabledReason
                  : item.hint;

              return (
                <button
                  key={item.key}
                  type="button"
                  role="menuitem"
                  disabled={item.disabled}
                  className={[
                    styles.item,
                    item.danger ? styles.itemDanger : '',
                    item.active ? styles.itemActive : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => {
                    if (item.disabled) return;
                    closeMenu(true);
                    item.onSelect();
                  }}
                >
                  <span className={styles.itemMain}>
                    {item.active && (
                      <Icon
                        name="check"
                        className={styles.activeIcon}
                      />
                    )}
                    <span>{item.label}</span>
                  </span>
                  {rightText && <span className={styles.hint}>{rightText}</span>}
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
