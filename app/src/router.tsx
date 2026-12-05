import { lazy, Suspense } from 'react';
import { createBrowserRouter, Navigate } from 'react-router-dom';
import type { RouteObject } from 'react-router-dom';
import { PlaceholderPage } from './pages/PlaceholderPage';

const DevUiPage = import.meta.env.DEV
  ? lazy(() => import('./pages/DevUi/DevUiPage').then((m) => ({ default: m.DevUiPage })))
  : null;

const routes: RouteObject[] = [
  { path: '/', element: <Navigate to="/devices" replace /> },
  { path: '/login', element: <PlaceholderPage title="登录" /> },
  { path: '/setup', element: <PlaceholderPage title="首次设置" /> },
  { path: '/devices', element: <PlaceholderPage title="设备" /> },
  { path: '/devices/:id', element: <PlaceholderPage title="设备跳转" /> },
  { path: '/devices/:id/overview', element: <PlaceholderPage title="概览" /> },
  { path: '/devices/:id/desktop', element: <PlaceholderPage title="远程桌面" /> },
  { path: '/devices/:id/terminal', element: <PlaceholderPage title="串口终端" /> },
  { path: '/devices/:id/hardware', element: <PlaceholderPage title="硬件" /> },
  { path: '/devices/:id/logs', element: <PlaceholderPage title="日志" /> },
  { path: '/devices/:id/advanced', element: <PlaceholderPage title="高级" /> },
  { path: '/devices/:id/advanced/:panel', element: <PlaceholderPage title="高级子页" /> },
  { path: '/audit', element: <PlaceholderPage title="操作记录" /> },
  { path: '/users', element: <PlaceholderPage title="用户" /> },
  { path: '/settings', element: <Navigate to="/settings/account" replace /> },
  { path: '/settings/account', element: <PlaceholderPage title="设置 · 我的账户" /> },
  { path: '/settings/security', element: <PlaceholderPage title="设置 · 安全" /> },
  { path: '/settings/system', element: <PlaceholderPage title="设置 · 系统" /> },
  ...(DevUiPage
    ? [
        {
          path: '/dev/ui',
          element: (
            <Suspense fallback={null}>
              <DevUiPage />
            </Suspense>
          ),
        },
      ]
    : []),
  { path: '*', element: <PlaceholderPage title="没有这个页面" showHomeLink /> },
];

export const router = createBrowserRouter(routes);
