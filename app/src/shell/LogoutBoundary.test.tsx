import { useEffect } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { realApi, setApi } from '../api';
import { getCsrfToken, setAuthHandlers, setCsrfToken } from '../api/client';
import { LogoutBoundary, useLogout } from './LogoutBoundary';
import { SESSION_QUERY_KEY } from './session';

const DEVICE_KEY = ['test-device'];

function TestWorkspace({ onUnmount }: { onUnmount: () => void }) {
  const logout = useLogout();
  useEffect(() => onUnmount, [onUnmount]);
  return (
    <>
      <h1>模拟设备画面</h1>
      <button type="button" onClick={logout}>
        退出登录
      </button>
    </>
  );
}

function renderLogout() {
  const queryClient = new QueryClient();
  queryClient.setQueryData(SESSION_QUERY_KEY, { csrfToken: 'mock-csrf' });
  queryClient.setQueryData(DEVICE_KEY, { name: '模拟设备' });
  const onUnmount = vi.fn();
  const router = createMemoryRouter([
    { path: '/', element: <TestWorkspace onUnmount={onUnmount} /> },
    { path: '/login', element: <h1>登录</h1> },
  ]);
  render(
    <QueryClientProvider client={queryClient}>
      <LogoutBoundary onLoggedOut={() => router.navigate('/login', { replace: true })}>
        <RouterProvider router={router} />
      </LogoutBoundary>
    </QueryClientProvider>,
  );
  return { onUnmount, queryClient, router };
}

beforeEach(() => {
  setApi(realApi);
  setCsrfToken('mock-csrf');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setAuthHandlers({});
  setCsrfToken(null);
});

it('未确认时移除工作台，网络错误或意外的 200 可重试，204 才返回登录', async () => {
  let rejectNetwork!: (error: Error) => void;
  const firstRequest = new Promise<Response>((_resolve, reject) => {
    rejectNetwork = reject;
  });
  const request = vi.fn<typeof fetch>()
    .mockReturnValueOnce(firstRequest)
    .mockResolvedValueOnce(new Response('{}', { status: 200 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', request);
  const { onUnmount, queryClient, router } = renderLogout();

  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
  expect(screen.getByRole('status')).toHaveTextContent('正在退出登录');
  expect(screen.queryByText('模拟设备画面')).not.toBeInTheDocument();
  expect(onUnmount).toHaveBeenCalledOnce();
  expect(router.state.location.pathname).toBe('/');

  await act(async () => rejectNetwork(new TypeError('测试网络不可用')));
  expect(screen.getByRole('alert')).toHaveTextContent('未能确认会话已退出');
  expect(getCsrfToken()).toBe('mock-csrf');

  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('未能确认会话已退出');
  expect(router.state.location.pathname).toBe('/');
  expect(queryClient.getQueryData(SESSION_QUERY_KEY)).toEqual({ csrfToken: 'mock-csrf' });
  expect(queryClient.getQueryData(DEVICE_KEY)).toEqual({ name: '模拟设备' });

  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('heading', { name: '登录' })).toBeVisible();
  expect(router.state.location.pathname).toBe('/login');
  expect(request).toHaveBeenCalledTimes(3);
  for (const call of request.mock.calls) {
    expect(call).toEqual([
      '/api/auth/logout',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: { 'X-CSRF-Token': 'mock-csrf' },
      }),
    ]);
  }
  expect(getCsrfToken()).toBeNull();
  expect(queryClient.getQueryData(SESSION_QUERY_KEY)).toBeNull();
  expect(queryClient.getQueryData(DEVICE_KEY)).toBeUndefined();
});

it('退出返回 401 未登录时直接进入登录页，不走全局会话过期提示', async () => {
  const onUnauthorized = vi.fn();
  setAuthHandlers({ onUnauthorized });
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({ error: 'unauthenticated', message: '登录已过期' }, { status: 401 }),
  ));
  const { queryClient, router } = renderLogout();

  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
  expect(await screen.findByRole('heading', { name: '登录' })).toBeVisible();
  expect(router.state.location.search).toBe('');
  expect(onUnauthorized).not.toHaveBeenCalled();
  expect(getCsrfToken()).toBeNull();
  expect(queryClient.getQueryData(SESSION_QUERY_KEY)).toBeNull();
});

it.each([
  ['代理 HTML 401', () => new Response('<h1>Authentication required</h1>', {
    status: 401,
    headers: { 'Content-Type': 'text/html' },
  })],
  ['没有错误码的 JSON 401', () => Response.json({ message: '未通过验证' }, { status: 401 })],
  ['用纯文本发送错误码的 401', () => new Response('{"error":"unauthenticated"}', {
    status: 401,
    headers: { 'Content-Type': 'text/plain' },
  })],
  ['重定向后的 204', () => Object.defineProperty(new Response(null, { status: 204 }), 'redirected', {
    value: true,
  })],
] as const)('%s 未确认退出，直接请求返回 204 后才进入登录页', async (_name, proxyResponse) => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(proxyResponse())
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', request);
  const { router } = renderLogout();

  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('未能确认会话已退出');
  expect(router.state.location.pathname).toBe('/');
  expect(getCsrfToken()).toBe('mock-csrf');

  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('heading', { name: '登录' })).toBeVisible();
  expect(request).toHaveBeenCalledTimes(2);
});

it('普通 API 的代理 HTML 401 不应宣告会话失效', async () => {
  const onUnauthorized = vi.fn();
  const request = vi.fn<typeof fetch>().mockResolvedValue(
    new Response('<h1>Authentication required</h1>', {
      status: 401,
      headers: { 'Content-Type': 'text/html' },
    }),
  );
  setAuthHandlers({ onUnauthorized });
  vi.stubGlobal('fetch', request);

  await expect(realApi.getSession()).rejects.toMatchObject({ status: 401, error: 'unexpected_response' });
  expect(onUnauthorized).not.toHaveBeenCalled();
  expect(request.mock.calls[0]?.[1]?.redirect).toBeUndefined();
});
