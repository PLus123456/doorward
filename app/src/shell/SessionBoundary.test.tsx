import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { QueryClient } from '@tanstack/react-query';
import type { SessionInfo } from '@contract';
import type { Api } from '../api';
import { realApi, setApi } from '../api';
import { clearLocalApiSession } from '../api/client';
import { useLogout } from './LogoutBoundary';
import { SessionBoundary } from './SessionBoundary';
import { useSession } from './session';

class LocalBroadcastChannel {
  static channels = new Set<LocalBroadcastChannel>();
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(readonly name: string) {
    LocalBroadcastChannel.channels.add(this);
  }

  postMessage(data: unknown) {
    for (const peer of LocalBroadcastChannel.channels) {
      if (peer !== this && peer.name === this.name) {
        peer.onmessage?.(new MessageEvent('message', { data }));
      }
    }
  }

  close() {
    LocalBroadcastChannel.channels.delete(this);
  }
}

const admin: SessionInfo = {
  user: {
    id: 'mock-admin',
    username: 'mock-admin',
    displayName: '模拟管理员',
    role: 'admin',
    totpEnabled: true,
    mustChangePassword: false,
    mustEnrollTotp: false,
  },
  csrfToken: 'mock-admin-csrf',
  idleTimeoutSec: 1800,
  expiresAt: '2030-01-01T00:00:00Z',
  server: { version: 'mock', https: true },
};
const viewer: SessionInfo = {
  ...admin,
  user: { ...admin.user, id: 'mock-viewer', username: 'mock-viewer', displayName: '模拟只读', role: 'viewer' },
  csrfToken: 'mock-viewer-csrf',
};
const PRIVATE_QUERY = ['mock-private-setting'];

function Workspace({ mounted, unmounted }: { mounted: (client: QueryClient) => void; unmounted: () => void }) {
  const session = useSession();
  const client = useQueryClient();
  const logout = useLogout();
  useEffect(() => {
    mounted(client);
    return unmounted;
  }, [client, mounted, unmounted]);

  return (
    <>
      <h1>{session.data?.user.displayName}</h1>
      <button type="button" onClick={logout}>退出登录</button>
      {session.data?.user.role === 'admin' && createPortal(
        <div role="dialog" aria-label="旧账户的凭据">模拟凭据</div>,
        document.body,
      )}
    </>
  );
}

function renderSession(getSession: Api['getSession']) {
  setApi({ ...realApi, getSession });
  const mounted = vi.fn<(client: QueryClient) => void>();
  const unmounted = vi.fn();
  const router = createMemoryRouter([
    { path: '/devices', element: <Workspace mounted={mounted} unmounted={unmounted} /> },
    { path: '/login', element: <h1>登录</h1> },
    { path: '/setup', element: <h1>首次设置</h1> },
  ], { initialEntries: ['/devices'] });
  render(
    <SessionBoundary router={router} sync>
      <RouterProvider router={router} />
    </SessionBoundary>,
  );
  return { mounted, unmounted, router };
}

beforeEach(() => vi.stubGlobal('BroadcastChannel', LocalBroadcastChannel));

afterEach(() => {
  cleanup();
  LocalBroadcastChannel.channels.clear();
  clearLocalApiSession();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setApi(realApi);
});

it('跨标签会话变动立即卸载旧视图，新账号用空缓存，晚到的旧复核无法恢复旧视图', async () => {
  let resolveFirst!: (value: SessionInfo) => void;
  const firstVerification = new Promise<SessionInfo>((resolve) => { resolveFirst = resolve; });
  const read = vi.fn<Api['getSession']>()
    .mockResolvedValueOnce(admin)
    .mockReturnValueOnce(firstVerification)
    .mockResolvedValueOnce(viewer);
  const { mounted, unmounted } = renderSession(read);
  expect(await screen.findByRole('heading', { name: '模拟管理员' })).toBeVisible();
  const oldClient = mounted.mock.calls[0][0];
  oldClient.setQueryData(PRIVATE_QUERY, '旧设置');
  const peer = new LocalBroadcastChannel('amt-console-session');

  act(() => peer.postMessage('session-changed'));
  expect(screen.getByRole('status')).toHaveTextContent('正在核对登录状态');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(unmounted).toHaveBeenCalledOnce();
  expect(oldClient.getQueryData(PRIVATE_QUERY)).toBeUndefined();

  act(() => peer.postMessage('session-changed'));
  expect(await screen.findByRole('heading', { name: '模拟只读' })).toBeVisible();
  await act(async () => resolveFirst(admin));
  expect(read.mock.calls[1][0]?.signal?.aborted).toBe(true);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(mounted.mock.calls[1][0]).not.toBe(oldClient);
  expect(mounted.mock.calls[1][0].getQueryData(PRIVATE_QUERY)).toBeUndefined();
  expect(screen.getByRole('heading', { name: '模拟只读' })).toBeVisible();
  peer.close();
});

it('切回可见页会遮住工作台和 portal，代理 HTML 401 保留重试，同会话恢复时不卸载', async () => {
  let respond!: (response: Response) => void;
  const proxyResponse = new Promise<Response>((resolve) => { respond = resolve; });
  const request = vi.fn<typeof fetch>()
    .mockReturnValueOnce(proxyResponse)
    .mockResolvedValueOnce(Response.json(admin));
  vi.stubGlobal('fetch', request);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const read = vi.fn<Api['getSession']>()
    .mockResolvedValueOnce(admin)
    .mockImplementation(realApi.getSession);
  const { mounted, unmounted, router } = renderSession(read);
  expect(await screen.findByRole('heading', { name: '模拟管理员' })).toBeVisible();

  fireEvent(document, new Event('visibilitychange'));
  expect(document.body).toHaveAttribute('data-amt-session-verifying');
  expect(screen.getByRole('status')).toHaveTextContent('正在核对登录状态');
  expect(screen.getByText('模拟凭据')).toBeInTheDocument();
  expect(unmounted).not.toHaveBeenCalled();

  await act(async () => respond(new Response('<h1>代理验证</h1>', {
    status: 401,
    headers: { 'Content-Type': 'text/html' },
  })));
  expect(screen.getByRole('alert')).toHaveTextContent('无法核对当前会话');
  expect(document.body).toHaveAttribute('data-amt-session-verifying');
  expect(router.state.location.pathname).toBe('/devices');

  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(document.body).not.toHaveAttribute('data-amt-session-verifying'));
  expect(mounted).toHaveBeenCalledOnce();
  expect(unmounted).not.toHaveBeenCalled();
  expect(request.mock.calls.map(([path]) => path)).toEqual(['/api/session', '/api/session']);
});

it('退出失败不发通知，确认后只向其他标签广播无凭据信号', async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: 'internal' }, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', request);
  const peer = new LocalBroadcastChannel('amt-console-session');
  const received = vi.fn<(event: MessageEvent) => void>();
  peer.onmessage = received;
  renderSession(async () => admin);
  expect(await screen.findByRole('heading', { name: '模拟管理员' })).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('未能确认会话已退出');
  expect(received).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('heading', { name: '登录' })).toBeVisible();
  expect(received.mock.calls.map(([event]) => event.data)).toEqual(['session-changed']);
  expect(request.mock.calls.map(([path]) => path)).toEqual(['/api/auth/logout', '/api/auth/logout']);
  peer.close();
});
