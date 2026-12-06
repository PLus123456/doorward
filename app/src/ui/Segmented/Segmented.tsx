import { useEffect, useLayoutEffect, useRef, useState } from 'react';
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

interface PillRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function readPressedRect(container: HTMLElement | null): PillRect | null {
  if (!container) return null;
  const activeEl = container.querySelector<HTMLElement>('[aria-pressed="true"]');
  if (!activeEl) return null;
  const { offsetLeft: left, offsetTop: top, offsetWidth: width, offsetHeight: height } = activeEl;
  if (width <= 0 || height <= 0) return null;
  return { left, top, width, height };
}

/** 按钮型分段选择器（带非线性滑动指示条） */
export function Segmented<T extends string | number = string>({
  ariaLabel,
  value,
  onChange,
  options,
  className,
}: SegmentedProps<T>) {
  const groupRef = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ rect: PillRect; animate: boolean } | null>(null);
  const optionsSignature = options.map((opt) => `${String(opt.value)}:${opt.label}`).join('|');

  useLayoutEffect(() => {
    const nextRect = readPressedRect(groupRef.current);
    if (!nextRect) {
      setPill(null);
      return;
    }
    setPill((prev) => ({
      rect: nextRect,
      animate: Boolean(
        prev &&
          (prev.rect.left !== nextRect.left ||
            prev.rect.top !== nextRect.top ||
            prev.rect.width !== nextRect.width ||
            prev.rect.height !== nextRect.height),
      ),
    }));
  }, [value, optionsSignature]);

  // 仅容器尺寸实际变化时即时重算，忽略初次 observe 回调，保留切换时的非线性滑动动画
  useEffect(() => {
    const container = groupRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    let lastWidth: number | null = null;
    let lastHeight: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      const w = Math.round(box?.width ?? container.clientWidth);
      const h = Math.round(box?.height ?? container.clientHeight);
      if (lastWidth === null || lastHeight === null) {
        lastWidth = w;
        lastHeight = h;
        return;
      }
      if (Math.abs(w - lastWidth) <= 6 && Math.abs(h - lastHeight) <= 2) return;
      lastWidth = w;
      lastHeight = h;
      const nextRect = readPressedRect(container);
      if (nextRect) {
        setPill({ rect: nextRect, animate: false });
      }
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const classes = [styles.group, pill ? styles.hasIndicator : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <div ref={groupRef} role="group" aria-label={ariaLabel} className={classes}>
      {pill && (
        <span
          aria-hidden="true"
          className={[styles.indicator, pill.animate ? styles.indicatorAnimated : '']
            .filter(Boolean)
            .join(' ')}
          style={{
            width: `${pill.rect.width}px`,
            height: `${pill.rect.height}px`,
            transform: `translate3d(${pill.rect.left}px, ${pill.rect.top}px, 0)`,
          }}
        />
      )}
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
