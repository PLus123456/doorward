import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router-dom';
import './styles/tokens.css';
import './styles/base.css';
import { setApi } from './api';
import { cancelPendingReauth, setAuthHandlers } from './api/client';
import { setLegacyPlaceholder, setSdk } from './sdk';
import { ActivityTracker } from './shell/ActivityTracker';
import { LogoutBoundary } from './shell/LogoutBoundary';
import { ReauthDialog } from './shell/ReauthDialog';
import { SESSION_QUERY_KEY } from './shell/session';
import { cancelAllPowerPolls } from './shell/usePowerAction';
import { ToastProvider } from './ui';
import { router } from './router';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

// 注册全局 401 会话过期与 403 首次设置拦截
setAuthHandlers({
  onUnauthorized: () => {
    const hadSession = Boolean(queryClient.getQueryData(SESSION_QUERY_KEY));
    if (!hadSession) {
      return;
    }

    cancelPendingReauth();
    cancelAllPowerPolls();
    queryClient.removeQueries({
      predicate: (q) => q.queryKey[0] !== SESSION_QUERY_KEY[0],
    });
    queryClient.setQueryData(SESSION_QUERY_KEY, null);

    const loc = router.state.location;
    if (loc.pathname === '/login') {
      return;
    }
    const from = `${loc.pathname}${loc.search}`;
    const sp = new URLSearchParams();
    if (from && from !== '/' && from !== '/setup') {
      sp.set('from', from);
    }
    sp.set('expired', '1');
    const qs = sp.toString();
    void router.navigate(qs ? `/login?${qs}` : '/login', { replace: true });
  },
  onSetupRequired: () => {
    void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
    if (router.state.location.pathname !== '/setup') {
      void router.navigate('/setup', { replace: true });
    }
  },
});

async function bootstrap() {
  // 仅在 VITE_MOCK === '1' 时动态引入 mock，确保正式构建产物不含 mock 代码
  if (import.meta.env.VITE_MOCK === '1') {
    const [{ mockApi }, { MOCK_LEGACY_PLACEHOLDER, mockSdk }] = await Promise.all([
      import('./api/mock'),
      import('./sdk/mock'),
    ]);
    setApi(mockApi);
    setSdk(mockSdk);
    setLegacyPlaceholder(MOCK_LEGACY_PLACEHOLDER);
  }

  const rootEl = document.getElementById('root');
  if (!rootEl) {
    throw new Error('找不到根节点 #root');
  }

  createRoot(rootEl).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <LogoutBoundary onLoggedOut={() => router.navigate('/login', { replace: true })}>
          <ToastProvider>
            <ActivityTracker>
              <RouterProvider router={router} />
              <ReauthDialog />
            </ActivityTracker>
          </ToastProvider>
        </LogoutBoundary>
      </QueryClientProvider>
    </StrictMode>,
  );
}

void bootstrap();
