import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import styles from './SegTabs.module.css';

export interface SegTabItem {
  key: string;
  label: string;
  to: string;
  active: boolean;
}

export interface SegTabsProps {
  ariaLabel: string;
  items: SegTabItem[];
  className?: string;
}

interface PillRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface SavedPillState {
  rect: PillRect;
  at: number;
}

const lastRectByGroup = new Map<string, SavedPillState>();
const ROUTE_GLIDE_WINDOW_MS = 450;

function readActiveRect(container: HTMLElement | null): PillRect | null {
  if (!container) return null;
  const activeEl = container.querySelector<HTMLElement>('[aria-current="page"]');
  if (!activeEl) return null;
  const { offsetLeft: left, offsetTop: top, offsetWidth: width, offsetHeight: height } = activeEl;
  if (width <= 0 || height <= 0) return null;
  return { left, top, width, height };
}

function sameRect(a: PillRect, b: PillRect): boolean {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

/** 路由型分段标签（带跨路由衔接的非线性滑动指示条） */
export function SegTabs({ ariaLabel, items, className }: SegTabsProps) {
  const navRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(false);
  const latestRectRef = useRef<PillRect | null>(null);
  const [pill, setPill] = useState<{ rect: PillRect; animate: boolean } | null>(null);

  const activeKey = items.find((item) => item.active)?.key ?? '';
  const itemsSignature = items.map((item) => `${item.key}:${item.label}`).join('|');

  useLayoutEffect(() => {
    const nextRect = readActiveRect(navRef.current);
    if (!nextRect) {
      setPill(null);
      return;
    }

    latestRectRef.current = nextRect;
    const saved = lastRectByGroup.get(ariaLabel);
    lastRectByGroup.set(ariaLabel, { rect: nextRect, at: Date.now() });

    let raf1 = 0;
    let raf2 = 0;

    if (!mountedRef.current) {
      mountedRef.current = true;
      const containerWidth = navRef.current?.scrollWidth ?? Infinity;
      const fitsContainer = saved ? saved.rect.left + saved.rect.width <= containerWidth + 2 : false;
      if (
        saved &&
        fitsContainer &&
        Date.now() - saved.at <= ROUTE_GLIDE_WINDOW_MS &&
        !sameRect(saved.rect, nextRect)
      ) {
        setPill({ rect: saved.rect, animate: false });
        raf1 = window.requestAnimationFrame(() => {
          raf2 = window.requestAnimationFrame(() => {
            setPill({ rect: nextRect, animate: true });
          });
        });
      } else {
        setPill({ rect: nextRect, animate: false });
      }
    } else {
      setPill((prev) => ({
        rect: nextRect,
        animate: Boolean(prev && !sameRect(prev.rect, nextRect)),
      }));
    }

    return () => {
      if (raf1) window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [ariaLabel, activeKey, itemsSignature]);

  // 卸载时刷新时间戳，确保停留较久后再切换相邻路由标签时也能平滑滑过去
  useEffect(() => {
    return () => {
      if (latestRectRef.current) {
        lastRectByGroup.set(ariaLabel, { rect: latestRectRef.current, at: Date.now() });
      }
    };
  }, [ariaLabel]);

  // 容器尺寸实际变化（如侧栏伸缩、窗口缩放）时无延迟贴合当前项；忽略初次 observe 触发，避免打断入场滑动
  useEffect(() => {
    const container = navRef.current;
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
      const nextRect = readActiveRect(container);
      if (!nextRect) return;
      latestRectRef.current = nextRect;
      lastRectByGroup.set(ariaLabel, { rect: nextRect, at: Date.now() });
      setPill({ rect: nextRect, animate: false });
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [ariaLabel]);

  const classes = [styles.tabs, pill ? styles.hasIndicator : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <nav ref={navRef} aria-label={ariaLabel} className={classes}>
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
      {items.map((item) => (
        <Link
          key={item.key}
          to={item.to}
          aria-current={item.active ? 'page' : undefined}
          className={item.active ? `${styles.tab} ${styles.active}` : styles.tab}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
