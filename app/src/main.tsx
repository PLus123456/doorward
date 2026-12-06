import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router-dom';
import './styles/tokens.css';
import './styles/base.css';
import { setApi } from './api';
import { setLegacyPlaceholder, setSdk } from './sdk';
import { ActivityTracker } from './shell/ActivityTracker';
import { ReauthDialog } from './shell/ReauthDialog';
import { SessionBoundary } from './shell/SessionBoundary';
import { ToastProvider } from './ui';
import { router } from './router';

async function bootstrap() {
  const mock = import.meta.env.VITE_MOCK === '1';
  // 仅在 VITE_MOCK === '1' 时动态引入 mock，确保正式构建产物不含 mock 代码
  if (mock) {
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
      <SessionBoundary router={router} sync={!mock}>
        <ToastProvider>
          <ActivityTracker>
            <RouterProvider router={router} />
            <ReauthDialog />
          </ActivityTracker>
        </ToastProvider>
      </SessionBoundary>
    </StrictMode>,
  );
}

void bootstrap();
