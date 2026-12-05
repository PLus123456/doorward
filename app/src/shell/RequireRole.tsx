import type { ReactNode } from 'react';
import type { Role } from '@contract';
import { isApiError } from '../api/client';
import { EmptyState, ErrorState, Panel, Skeleton } from '../ui';
import { hasRole, useSession } from './session';

export interface RequireRoleProps {
  role: Role;
  children: ReactNode;
}

/** 工作区角色守卫：权限不足时在当前工作区显示提示，不跳转路由 */
export function RequireRole({ role, children }: RequireRoleProps) {
  const { data, error, isPending, refetch } = useSession();

  if (isPending) {
    return (
      <Panel>
        <Skeleton lines={2} />
      </Panel>
    );
  }

  if (error) {
    const message = isApiError(error)
      ? error.message
      : error instanceof Error && error.message
        ? error.message
        : '会话信息读不到，请稍后再试。';
    return (
      <Panel>
        <ErrorState message={message} onRetry={() => void refetch()} />
      </Panel>
    );
  }

  if (!data) {
    return null;
  }

  if (!hasRole(data.user.role, role)) {
    return (
      <Panel>
        <EmptyState message="你的账号没有这个权限。" />
      </Panel>
    );
  }

  return <>{children}</>;
}
