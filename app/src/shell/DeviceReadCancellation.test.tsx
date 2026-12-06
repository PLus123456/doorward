import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeviceDetail, Hardware, SessionInfo } from '@contract';
import { realApi, setApi } from '../api';
import { getCsrfToken, setAuthHandlers, setCsrfToken } from '../api/client';
import { createInitialDevices } from '../api/mock/data';
import { DeviceHardwarePage } from '../pages/DeviceHardware/DeviceHardwarePage';
import { DeviceLogsPage } from '../pages/DeviceLogs/DeviceLogsPage';
import { DeviceOverviewPage } from '../pages/DeviceOverview/DeviceOverviewPage';
import { ToastProvider } from '../ui';
import { SESSION_QUERY_KEY, useSession } from './session';

const { device, overviewError } = createInitialDevices()[0];
const detail: DeviceDetail = { ...device, overview: null, overviewError, availablePowerActions: [], activeSessions: [] };
const deviceApi = `/api/devices/${device.id}`;
const hardwarePage = `/devices/${device.id}/hardware`;
const hardware: Hardware = {
  platform: [{ label: '型号', value: '测试工作站' }],
  bios: [], baseboard: [], processors: [], memory: [], storage: [],
};
const session: SessionInfo = {
  user: {
    id: 'admin', username: 'admin', displayName: '管理员', role: 'admin',
    totpEnabled: true, mustEnrollTotp: false, mustChangePassword: false,
  },
  csrfToken: 'test-csrf', idleTimeoutSec: 1800, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  server: { version: 'test', https: true },
};

function SessionProbe() {
  useSession();
  return <p>读取会话</p>;
}

function renderRoutes(initialEntry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Link to="/away">离开当前页面</Link>
          <Link to={hardwarePage}>返回硬件</Link>
          <Routes>
            <Route path="/devices/:id/hardware" element={<DeviceHardwarePage />} />
            <Route path="/devices/:id/logs" element={<DeviceLogsPage />} />
            <Route path="/devices/:id/overview" element={<DeviceOverviewPage />} />
            <Route path="/session-check" element={<SessionProbe />} />
            <Route path="/away" element={<h1>其他页面</h1>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return client;
}

function deferReads(paths: string[]) {
  const waiting = new Set(paths);
  const signals = new Map<string, AbortSignal>();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const path = String(url);
    if (waiting.has(path)) {
      const signal = init?.signal;
      if (signal) signals.set(path, signal);
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    if (path === deviceApi) return Response.json(detail);
    if (path === `${deviceApi}/hardware`) return Response.json(hardware);
    if (path === '/api/session') return Response.json(session);
    if (path.startsWith('/api/audit?')) return Response.json({ items: [], page: 1, pageSize: 5, total: 0 });
    throw new Error(`意外的测试请求 ${path}`);
  });
  return { waiting, signals };
}

beforeEach(() => setApi(realApi));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setAuthHandlers({});
  setCsrfToken(null);
});

it.each([
  { label: '设备详情', path: deviceApi, key: ['device', device.id] },
  { label: '硬件', path: `${deviceApi}/hardware`, key: ['hardware', device.id] },
])('离开设备页面会取消未完成的 $label 读取，返回时能重新加载', async ({ path, key }) => {
  const { waiting, signals } = deferReads([path]);
  const client = renderRoutes(hardwarePage);
  await waitFor(() => expect(signals.get(path)?.aborted).toBe(false));
  fireEvent.click(screen.getByRole('link', { name: '离开当前页面' }));
  expect(await screen.findByRole('heading', { name: '其他页面' })).toBeVisible();
  expect(signals.get(path)?.aborted).toBe(true);
  expect(client.getQueryState(key)?.error).toBeNull();

  waiting.delete(path);
  fireEvent.click(screen.getByRole('link', { name: '返回硬件' }));
  expect(await screen.findByText('测试工作站')).toBeVisible();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it.each([
  { label: '重新获取', path: `${deviceApi}?fresh=1` },
  { label: '测试连接', path: `${deviceApi}/test` },
])('离开设备概览会取消「$label」请求并保持无错误提示', async ({ label, path }) => {
  const { signals } = deferReads([path]);
  renderRoutes(`/devices/${device.id}/overview`);
  fireEvent.click(await screen.findByRole('button', { name: label }));
  await waitFor(() => expect(signals.get(path)?.aborted).toBe(false));
  fireEvent.click(screen.getByRole('link', { name: '离开当前页面' }));
  expect(await screen.findByRole('heading', { name: '其他页面' })).toBeVisible();
  expect(signals.get(path)?.aborted).toBe(true);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('切换日志标签取消原标签的读取，离开日志页取消当前读取', async () => {
  const events = `${deviceApi}/events?page=1&pageSize=15`;
  const audit = `${deviceApi}/amt-audit?page=1&pageSize=15`;
  const { signals } = deferReads([events, audit]);
  const client = renderRoutes(`/devices/${device.id}/logs`);
  await waitFor(() => expect(signals.get(events)?.aborted).toBe(false));
  fireEvent.click(screen.getByRole('link', { name: 'AMT 审计日志' }));
  await waitFor(() => expect(signals.get(audit)?.aborted).toBe(false));
  expect(signals.get(events)?.aborted).toBe(true);
  expect(client.getQueryState(['device-amt-events', device.id, 1, 15])?.error).toBeNull();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('link', { name: '离开当前页面' }));
  expect(await screen.findByRole('heading', { name: '其他页面' })).toBeVisible();
  expect(signals.get(audit)?.aborted).toBe(true);
  expect(client.getQueryState(['device-amt-audit', device.id, 1, 15])?.error).toBeNull();
});

it('会话探测取消后延迟到达的响应不会触发重新登录', async () => {
  const onUnauthorized = vi.fn();
  setAuthHandlers({ onUnauthorized });
  setCsrfToken('current-csrf');
  let signal: AbortSignal | null | undefined;
  let respond!: (response: Response) => void;
  const result = new Promise<Response>(resolve => { respond = resolve; });
  vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    signal = init?.signal;
    return result;
  });
  const client = renderRoutes('/session-check');
  await waitFor(() => expect(signal?.aborted).toBe(false));
  fireEvent.click(screen.getByRole('link', { name: '离开当前页面' }));
  expect(signal?.aborted).toBe(true);
  await act(async () => respond(Response.json({ error: 'unauthenticated' }, { status: 401 })));
  expect(onUnauthorized).not.toHaveBeenCalled();
  expect(getCsrfToken()).toBe('current-csrf');
  expect(client.getQueryState(SESSION_QUERY_KEY)?.error).toBeNull();
});
