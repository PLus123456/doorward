import type { ReactNode } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { isApiError } from '../api/client';
import { ErrorState, Skeleton } from '../ui';
import { isUnauthenticatedError, useSession } from './session';
import styles from './RequireAuth.module.css';

export interface RequireAuthProps {
  allowSetup?: boolean;
  children?: ReactNode;
}

/** 路由登录守卫：校验会话状态并拦截未登录或需首次设置的访问 */
export function RequireAuth({ allowSetup = false, children }: RequireAuthProps) {
  const location = useLocation();
  const { data, error, isPending, refetch } = useSession();

  if (isPending) {
    return (
      <div className={styles.center} aria-busy="true">
        <div className={styles.skeletonBox}>
          <Skeleton width="55%" height={20} />
          <Skeleton lines={2} />
        </div>
      </div>
    );
  }

  if (error && !isUnauthenticatedError(error)) {
    const message = isApiError(error)
      ? error.message
      : error instanceof Error && error.message
        ? error.message
        : '会话信息读不到，请稍后再试。';
    return (
      <div className={styles.center}>
        <ErrorState message={message} onRetry={() => void refetch()} />
      </div>
    );
  }

  if (isUnauthenticatedError(error) || !data) {
    const loginTo =
      location.pathname === '/setup'
        ? '/login'
        : `/login?from=${encodeURIComponent(location.pathname + location.search)}`;
    return <Navigate to={loginTo} replace />;
  }

  if (!allowSetup && (data.user.mustChangePassword || data.user.mustEnrollTotp)) {
    return <Navigate to="/setup" replace />;
  }

  return <>{children ?? <Outlet />}</>;
}
