import { lazy, Suspense } from 'react';
import { createBrowserRouter, Navigate, useParams } from 'react-router-dom';
import type { RouteObject } from 'react-router-dom';
import { DeviceDesktopPage } from './pages/DeviceDesktop/DeviceDesktopPage';
import { DeviceHardwarePage } from './pages/DeviceHardware/DeviceHardwarePage';
import { DeviceLogsPage } from './pages/DeviceLogs/DeviceLogsPage';
import { DeviceOverviewPage } from './pages/DeviceOverview/DeviceOverviewPage';
import { DeviceTerminalPage } from './pages/DeviceTerminal/DeviceTerminalPage';
import { DevicePlaceholderPage } from './pages/Devices/DevicePlaceholderPage';
import { DevicesRedirectPage } from './pages/Devices/DevicesRedirectPage';
import { LoginPage } from './pages/Login/LoginPage';
import { PlaceholderPage } from './pages/PlaceholderPage';
import { SetupPage } from './pages/Setup/SetupPage';
import { AppShell } from './shell/AppShell';
import { RequireAuth } from './shell/RequireAuth';
import { RequireRole } from './shell/RequireRole';

const DevUiPage = import.meta.env.DEV
  ? lazy(() => import('./pages/DevUi/DevUiPage').then((m) => ({ default: m.DevUiPage })))
  : null;

function DeviceIndexRedirect() {
  const { id } = useParams();
  return <Navigate to={`/devices/${encodeURIComponent(id ?? '')}/overview`} replace />;
}

const routes: RouteObject[] = [
  { path: '/', element: <Navigate to="/devices" replace /> },
  { path: '/login', element: <LoginPage /> },
  {
    path: '/setup',
    element: (
      <RequireAuth allowSetup>
        <SetupPage />
      </RequireAuth>
    ),
  },
  {
    element: <RequireAuth />,
    children: [
      {
        element: <AppShell />,
        children: [
          { path: '/devices', element: <DevicesRedirectPage /> },
          { path: '/devices/:id', element: <DeviceIndexRedirect /> },
          { path: '/devices/:id/overview', element: <DeviceOverviewPage /> },
          {
            path: '/devices/:id/desktop',
            element: (
              <RequireRole role="operator">
                <DeviceDesktopPage />
              </RequireRole>
            ),
          },
          {
            path: '/devices/:id/terminal',
            element: (
              <RequireRole role="operator">
                <DeviceTerminalPage />
              </RequireRole>
            ),
          },
          {
            path: '/devices/:id/hardware',
            element: <DeviceHardwarePage />,
          },
          {
            path: '/devices/:id/logs',
            element: <DeviceLogsPage />,
          },
          {
            path: '/devices/:id/advanced',
            element: (
              <RequireRole role="admin">
                <DevicePlaceholderPage tab="advanced" section="高级" />
              </RequireRole>
            ),
          },
          {
            path: '/devices/:id/advanced/:panel',
            element: (
              <RequireRole role="admin">
                <DevicePlaceholderPage tab="advanced" section="高级子页" />
              </RequireRole>
            ),
          },
          { path: '/audit', element: <PlaceholderPage title="操作记录" /> },
          {
            path: '/users',
            element: (
              <RequireRole role="admin">
                <PlaceholderPage title="用户" />
              </RequireRole>
            ),
          },
          { path: '/settings', element: <Navigate to="/settings/account" replace /> },
          { path: '/settings/account', element: <PlaceholderPage title="设置 · 我的账户" /> },
          {
            path: '/settings/security',
            element: (
              <RequireRole role="admin">
                <PlaceholderPage title="设置 · 安全" />
              </RequireRole>
            ),
          },
          {
            path: '/settings/system',
            element: (
              <RequireRole role="admin">
                <PlaceholderPage title="设置 · 系统" />
              </RequireRole>
            ),
          },
        ],
      },
    ],
  },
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
