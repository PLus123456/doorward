import { useEffect, useState } from 'react';

export type ViewportMode = 'mobile' | 'compact' | 'wide';

/**
 * 按视口宽度与宽高比决定侧栏形态：
 * - mobile：<= 640px（手机竖屏、折叠屏外屏）→ 紧凑顶栏 + 侧滑抽屉
 * - wide：>= 1160px 且宽高比 >= 1.28（标准宽屏桌面）→ 侧栏默认常驻，可一键收起
 * - compact：其余区间（近 1:1 窗口、分屏、三星折叠屏展开内屏、平板）→ 56px 窄条，悬停半透明浮出，点击展开
 */
export function computeViewportMode(width: number, height: number): ViewportMode {
  if (width <= 640) {
    return 'mobile';
  }
  const ratio = height > 0 ? width / height : 1.5;
  if (width >= 1160 && ratio >= 1.28) {
    return 'wide';
  }
  return 'compact';
}

function readViewportMode(): ViewportMode {
  if (typeof window === 'undefined') {
    return 'wide';
  }
  return computeViewportMode(window.innerWidth, window.innerHeight);
}

/** 动态监听窗口尺寸与屏幕方向变化，返回当前侧栏适配模式 */
export function useViewportMode(): ViewportMode {
  const [mode, setMode] = useState<ViewportMode>(readViewportMode);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleResize = () => {
      setMode(readViewportMode());
    };
    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleResize);
    };
  }, []);

  return mode;
}
