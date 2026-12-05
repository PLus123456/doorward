import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router-dom';
import './styles/tokens.css';
import './styles/base.css';
import { setApi } from './api';
import { setAuthHandlers } from './api/client';
import { setSdk } from './sdk';
import { SESSION_QUERY_KEY } from './shell/session';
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
    queryClient.removeQueries();

    const loc = router.state.location;
    if (loc.pathname === '/login') {
      return;
    }
    const from = `${loc.pathname}${loc.search}`;
    const sp = new URLSearchParams();
    if (from && from !== '/' && from !== '/setup') {
      sp.set('from', from);
    }
    if (hadSession) {
      sp.set('expired', '1');
    }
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
  // 仅在开发模式启用 VITE_MOCK 时动态引入 mock，确保正式构建产物不含 mock 代码
  if (import.meta.env.VITE_MOCK) {
    const [{ mockApi }, { mockSdk }] = await Promise.all([
      import('./api/mock'),
      import('./sdk/mock'),
    ]);
    setApi(mockApi);
    setSdk(mockSdk);
  }

  const rootEl = document.getElementById('root');
  if (!rootEl) {
    throw new Error('找不到根节点 #root');
  }

  createRoot(rootEl).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <RouterProvider router={router} />
        </ToastProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

void bootstrap();
