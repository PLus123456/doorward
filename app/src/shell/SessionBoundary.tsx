import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createPortal } from 'react-dom';
import type { RouterProviderProps } from 'react-router-dom';
import type { SessionInfo } from '@contract';
import { getApi } from '../api';
import { cancelPendingReauth, clearLocalApiSession, setAuthHandlers, setCsrfToken } from '../api/client';
import { subscribeToSessionChanges } from '../api/sessionChannel';
import { ErrorState } from '../ui';
import { LogoutBoundary } from './LogoutBoundary';
import { isUnauthenticatedError, SESSION_QUERY_KEY } from './session';
import { cancelAllPowerPolls } from './usePowerAction';
import styles from './RequireAuth.module.css';
import verificationStyles from './SessionBoundary.module.css';

interface Workspace {
  client: QueryClient;
  version: number;
}

type VerificationStatus = 'checking' | 'failed';

function verificationContent(status: VerificationStatus, retry: () => void) {
  return status === 'checking' ? (
    <p role="status">正在核对登录状态…</p>
  ) : (
    <ErrorState message="无法核对当前会话" onRetry={retry} />
  );
}

function createWorkspace(version: number): Workspace {
  return {
    client: new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    }),
    version,
  };
}

function sameSession(previous: SessionInfo | null | undefined, current: SessionInfo | null): boolean {
  if (!previous || !current) return previous === current;
  return (
    previous.user.id === current.user.id &&
    previous.user.role === current.user.role &&
    previous.user.mustChangePassword === current.user.mustChangePassword &&
    previous.user.mustEnrollTotp === current.user.mustEnrollTotp &&
    previous.csrfToken === current.csrfToken
  );
}

interface SessionBoundaryProps {
  router: RouterProviderProps['router'];
  sync: boolean;
  children: ReactNode;
}

/** 每次会话切换都创建新的缓存，旧页面的在途更新只会写入原来的缓存。 */
export function SessionBoundary({ router, sync, children }: SessionBoundaryProps) {
  const [view, setView] = useState(() => ({
    workspace: createWorkspace(0),
    phase: 'ready' as 'ready' | VerificationStatus,
  }));
  const [cover, setCover] = useState<VerificationStatus | null>(null);
  const active = useRef(view.workspace);
  const verification = useRef<AbortController | null>(null);

  const replaceWorkspace = useCallback(() => {
    document.body.setAttribute('data-amt-session-verifying', '');
    cancelPendingReauth();
    cancelAllPowerPolls();
    clearLocalApiSession();
    const old = active.current;
    const workspace = createWorkspace(old.version + 1);
    active.current = workspace;
    old.client.clear();
    setCover(null);
    setView({ workspace, phase: 'checking' });
    return workspace;
  }, []);

  const verify = useCallback(async (changed: boolean) => {
    const previousWorkspace = active.current;
    const previous = previousWorkspace.client.getQueryData<SessionInfo | null>(SESSION_QUERY_KEY);
    if (!changed && (verification.current || previous === undefined)) return;

    verification.current?.abort();
    const controller = new AbortController();
    verification.current = controller;
    let workspace = previousWorkspace;
    if (changed) {
      workspace = replaceWorkspace();
    } else {
      // 先遮住工作台与 portal，普通切页仍保留已挂载的流。
      document.body.setAttribute('data-amt-session-verifying', '');
      setCover('checking');
    }

    try {
      let session: SessionInfo | null;
      try {
        session = await getApi().getSession({ signal: controller.signal, reconcile: true });
      } catch (error) {
        if (!isUnauthenticatedError(error)) throw error;
        session = null;
      }

      if (controller.signal.aborted) return;
      if (!changed && sameSession(previous, session)) {
        setCover(null);
        return;
      }
      if (!changed) workspace = replaceWorkspace();
      setCsrfToken(session?.csrfToken ?? null);
      workspace.client.setQueryData(SESSION_QUERY_KEY, session);
      const needsSetup = session?.user.mustChangePassword || session?.user.mustEnrollTotp;
      await router.navigate(needsSetup ? '/setup' : session ? '/devices' : '/login', { replace: true });
      if (!controller.signal.aborted) setView({ workspace, phase: 'ready' });
    } catch {
      if (controller.signal.aborted) return;
      if (workspace !== previousWorkspace) {
        setView({ workspace, phase: 'failed' });
      } else {
        setCover('failed');
      }
    } finally {
      if (verification.current === controller) verification.current = null;
    }
  }, [replaceWorkspace, router]);

  const finishSignOut = useCallback(async (path: string) => {
    verification.current?.abort();
    const workspace = replaceWorkspace();
    workspace.client.setQueryData(SESSION_QUERY_KEY, null);
    await router.navigate(path, { replace: true });
    if (active.current === workspace) setView({ workspace, phase: 'ready' });
  }, [replaceWorkspace, router]);

  const covered = view.phase === 'ready' && cover !== null;
  useLayoutEffect(() => {
    document.body.toggleAttribute('data-amt-session-verifying', covered);
    return () => document.body.removeAttribute('data-amt-session-verifying');
  }, [covered, view.phase, view.workspace.version]);

  useLayoutEffect(() => {
    setAuthHandlers({
      onUnauthorized: () => {
        if (!active.current.client.getQueryData(SESSION_QUERY_KEY)) return;
        const { pathname, search } = router.state.location;
        const params = new URLSearchParams({ expired: '1' });
        if (pathname !== '/' && pathname !== '/login' && pathname !== '/setup') {
          params.set('from', pathname + search);
        }
        void finishSignOut(pathname === '/login' ? '/login' : `/login?${params}`);
      },
      onSetupRequired: () => {
        void active.current.client.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
        if (router.state.location.pathname !== '/setup') {
          void router.navigate('/setup', { replace: true });
        }
      },
    });
    return () => setAuthHandlers({});
  }, [finishSignOut, router]);

  useLayoutEffect(() => {
    if (!sync) return;
    const unsubscribe = subscribeToSessionChanges(() => void verify(true));
    const onVisible = () => {
      if (document.visibilityState === 'visible') void verify(false);
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void verify(false);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onPageShow);
      verification.current?.abort();
      verification.current = null;
    };
  }, [sync, verify]);

  if (view.phase !== 'ready') {
    return (
      <main className={styles.center}>
        {verificationContent(view.phase, () => void verify(true))}
      </main>
    );
  }

  const { workspace } = view;
  return (
    <>
      <QueryClientProvider key={workspace.version} client={workspace.client}>
        <LogoutBoundary
          onLoggedOut={() => active.current === workspace ? finishSignOut('/login') : verify(true)}
        >
          {children}
        </LogoutBoundary>
      </QueryClientProvider>
      {cover && createPortal(
        <main className={verificationStyles.verification}>
          {verificationContent(cover, () => void verify(false))}
        </main>,
        document.body,
      )}
    </>
  );
}
