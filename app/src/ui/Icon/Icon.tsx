import type { CSSProperties, ReactNode } from 'react';
import styles from './Icon.module.css';

export type IconName =
  | 'monitor'
  | 'terminal'
  | 'power'
  | 'plus'
  | 'chevron-down'
  | 'chevron-right'
  | 'chevron-left'
  | 'user'
  | 'lock'
  | 'gate'
  | 'list'
  | 'sliders'
  | 'keyboard'
  | 'clipboard'
  | 'camera'
  | 'disc'
  | 'fullscreen'
  | 'logout'
  | 'check'
  | 'warn'
  | 'more'
  | 'refresh'
  | 'copy'
  | 'download'
  | 'sidebar'
  | 'menu'
  | 'close';

export interface IconProps {
  name: IconName;
  className?: string;
  style?: CSSProperties;
}

// 统一 16x16 线条图标路径，严格对齐参考页与 canvas-brief.md
const ICONS: Record<IconName, ReactNode> = {
  monitor: (
    <>
      <rect x="2" y="3" width="12" height="8" rx="1.5" />
      <path d="M6 13.5h4M8 11v2.5" />
    </>
  ),
  terminal: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M5 6.5l2 1.5-2 1.5M8.5 10H11" />
    </>
  ),
  power: (
    <>
      <path d="M8 2.5v5" />
      <path d="M4.6 4.6a4.8 4.8 0 1 0 6.8 0" />
    </>
  ),
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  'chevron-down': <path d="M4 6l4 4 4-4" />,
  'chevron-right': <path d="M6 4l4 4-4 4" />,
  'chevron-left': <path d="M10 3.5L5.5 8l4.5 4.5" />,
  user: (
    <>
      <circle cx="8" cy="5.5" r="2.5" />
      <path d="M3 13.5c.6-2.4 2.6-3.5 5-3.5s4.4 1.1 5 3.5" />
    </>
  ),
  lock: (
    <>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" />
    </>
  ),
  gate: (
    <>
      <path d="M3.5 14V7a4.5 4.5 0 0 1 9 0v7z" />
      <path d="M5.9 8.3l1.7 1.4-1.7 1.4M8.7 11.6h1.9" />
    </>
  ),
  list: <path d="M5.5 4.5h7M5.5 8h7M5.5 11.5h7M3 4.5h.01M3 8h.01M3 11.5h.01" />,
  sliders: (
    <>
      <path d="M3 5h6M12 5h1M3 11h1M7 11h6" />
      <circle cx="10.5" cy="5" r="1.5" />
      <circle cx="5.5" cy="11" r="1.5" />
    </>
  ),
  keyboard: (
    <>
      <rect x="1.5" y="4" width="13" height="8" rx="1.5" />
      <path d="M4 7h.01M6.5 7h.01M9 7h.01M11.5 7h.01M5 9.5h6" />
    </>
  ),
  clipboard: (
    <>
      <rect x="3.5" y="3.5" width="9" height="10" rx="1.5" />
      <path d="M6 3.5V2.5h4v1" />
    </>
  ),
  camera: (
    <>
      <rect x="2" y="4.5" width="12" height="8.5" rx="1.5" />
      <circle cx="8" cy="8.8" r="2.2" />
      <path d="M6 4.5l.8-1.5h2.4l.8 1.5" />
    </>
  ),
  disc: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <circle cx="8" cy="8" r="1.5" />
    </>
  ),
  fullscreen: <path d="M3 6V3h3M10 3h3v3M13 10v3h-3M6 13H3v-3" />,
  logout: <path d="M6.5 2.5h-3v11h3M10 5l3 3-3 3M13 8H6.5" />,
  check: <path d="M3.5 8.5l3 3 6-7" />,
  warn: <path d="M8 3v6M8 12h.01" />,
  more: <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" />,
  refresh: <path d="M13 8a5 5 0 1 1-1.5-3.5M13 3v2.5h-2.5" />,
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M3.5 10.5v-7a1 1 0 0 1 1-1h6" />
    </>
  ),
  download: <path d="M8 2.5v8M4.5 7.5L8 11l3.5-3.5M3 13.5h10" />,
  sidebar: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <path d="M6 2.5v11" />
    </>
  ),
  menu: <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
};

/** 通用 16×16 线条图标 */
export function Icon({ name, className, style }: IconProps) {
  return (
    <svg
      className={className ? `${styles.icon} ${className}` : styles.icon}
      viewBox="0 0 16 16"
      aria-hidden="true"
      style={style}
    >
      {ICONS[name]}
    </svg>
  );
}
