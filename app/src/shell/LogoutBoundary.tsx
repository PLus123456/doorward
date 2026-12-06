import { createContext, useContext, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getApi } from '../api';
import { cancelPendingReauth, setCsrfToken } from '../api/client';
import { ErrorState } from '../ui';
import { isUnauthenticatedError, SESSION_QUERY_KEY } from './session';
import { cancelAllPowerPolls } from './usePowerAction';
import styles from './RequireAuth.module.css';

const LogoutContext = createContext<(() => void) | null>(null);

export function useLogout() {
  const logout = useContext(LogoutContext);
  if (!logout) throw new Error('退出登录按钮需要位于 LogoutBoundary 内');
  return logout;
}

interface LogoutBoundaryProps {
  children: ReactNode;
  onLoggedOut: () => void | Promise<void>;
}

/** 退出尚未确认时卸载工作台和首次设置，关闭流并保留重试所需的会话。 */
export function LogoutBoundary({ children, onLoggedOut }: LogoutBoundaryProps) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<'idle' | 'pending' | 'failed'>('idle');
  const inFlight = useRef(false);

  async function logout() {
    if (inFlight.current) return;
    inFlight.current = true;
    setState('pending');
    cancelPendingReauth();
    cancelAllPowerPolls();

    try {
      await getApi().logout();
    } catch (error) {
      if (!isUnauthenticatedError(error)) {
        inFlight.current = false;
        setState('failed');
        return;
      }
    }

    await queryClient.cancelQueries();
    queryClient.clear();
    queryClient.setQueryData(SESSION_QUERY_KEY, null);
    setCsrfToken(null);
    await onLoggedOut();
    inFlight.current = false;
    setState('idle');
  }

  if (state !== 'idle') {
    return (
      <main className={styles.center}>
        {state === 'pending' ? (
          <p role="status">正在退出登录…</p>
        ) : (
          <ErrorState message="未能确认会话已退出" onRetry={() => void logout()} />
        )}
      </main>
    );
  }

  return <LogoutContext.Provider value={() => void logout()}>{children}</LogoutContext.Provider>;
}
