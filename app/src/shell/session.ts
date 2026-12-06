import { useQuery } from '@tanstack/react-query';
import type { Role, SessionInfo } from '@contract';
import { getApi } from '../api';
import { isApiError } from '../api/client';

export const SESSION_QUERY_KEY = ['session'] as const;

const ROLE_RANK: Record<Role, number> = {
  viewer: 1,
  operator: 2,
  admin: 3,
};

/** 判断错误是否为未登录（401 unauthenticated） */
export function isUnauthenticatedError(err: unknown): boolean {
  return isApiError(err) && err.status === 401 && err.error === 'unauthenticated';
}

/** 判断用户角色是否满足最低所需角色（admin >= operator >= viewer） */
export function hasRole(userRole: Role, required: Role): boolean {
  return ROLE_RANK[userRole] >= ROLE_RANK[required];
}

/** 校验 ?from= 回跳路径，不合法或指向登录/首次设置页时回退到 /devices */
export function safeFromPath(raw: string | null): string {
  if (!raw) return '/devices';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) {
    return '/devices';
  }
  const pathname = raw.split(/[?#]/)[0];
  if (pathname === '/login' || pathname === '/setup') {
    return '/devices';
  }
  return raw;
}

/** 读取当前登录会话；401 unauthenticated 缓存为 null 避免打开登录页重复探测，其余错误原样暴露 */
export function useSession() {
  return useQuery<SessionInfo | null>({
    queryKey: SESSION_QUERY_KEY,
    queryFn: async ({ signal }) => {
      try {
        return await getApi().getSession({ signal });
      } catch (err) {
        if (isUnauthenticatedError(err)) {
          return null;
        }
        throw err;
      }
    },
    retry: false,
    staleTime: 30_000,
  });
}
