import { useCallback, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getApi } from '../api';
import { SESSION_QUERY_KEY } from './session';

const DEFAULT_INTERVAL_MS = 60_000;

export interface ActivityTrackerProps {
  children: ReactNode;
  /** 仅测试覆盖用，默认每 60 秒检查一次 */
  intervalMs?: number;
}

/**
 * 监听应用最外层元素的交互事件（pointerdown / wheel / keydown），
 * 每分钟检查一次，有交互且已登录且页面可见时调用一次 touchSession。
 */
export function ActivityTracker({
  children,
  intervalMs = DEFAULT_INTERVAL_MS,
}: ActivityTrackerProps) {
  const queryClient = useQueryClient();
  const hasActivityRef = useRef(false);

  const markActive = useCallback(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return;
    }
    hasActivityRef.current = true;
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!hasActivityRef.current) {
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }
      if (!queryClient.getQueryData(SESSION_QUERY_KEY)) {
        hasActivityRef.current = false;
        return;
      }

      hasActivityRef.current = false;
      void getApi()
        .touchSession()
        .catch(() => {
          // 401 已由全局客户端钩子处理，其余瞬时网络错误待下个周期继续上报
        });
    }, intervalMs);

    return () => window.clearInterval(timer);
  }, [queryClient, intervalMs]);

  return (
    <div
      style={{ minHeight: '100vh' }}
      onPointerDownCapture={markActive}
      onWheelCapture={markActive}
      onKeyDownCapture={markActive}
    >
      {children}
    </div>
  );
}
