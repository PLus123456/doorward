import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router-dom';
import './styles/tokens.css';
import './styles/base.css';
import { setApi } from './api';
import { setSdk } from './sdk';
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
