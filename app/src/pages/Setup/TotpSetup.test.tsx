import { StrictMode } from 'react';
import type { ReactElement } from 'react';
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionInfo, TotpSetup } from '@contract';
import { realApi, setApi } from '../../api';
import { mockApi } from '../../api/mock';
import { LogoutBoundary } from '../../shell/LogoutBoundary';
import { ToastProvider } from '../../ui';
import { AccountSettingsPage } from '../Settings/AccountSettingsPage';
import { SetupPage } from './SetupPage';

function session(overrides?: Partial<SessionInfo['user']>): SessionInfo {
  return {
    user: {
      id: 'test-admin',
      username: 'admin',
      displayName: '测试管理员',
      role: 'admin',
      totpEnabled: false,
      mustChangePassword: false,
      mustEnrollTotp: false,
      ...overrides,
    },
    csrfToken: 'test-token',
    idleTimeoutSec: 1800,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    server: { version: 'test', https: true },
  };
}

function setup(secret: string): TotpSetup {
  return {
    secret,
    otpauthUrl: `otpauth://totp/AMT:admin?secret=${secret}`,
    qrSvg: '<svg role="img" aria-label="两步验证二维码"></svg>',
  };
}

function deferredSetup() {
  let resolve!: (value: TotpSetup) => void;
  const promise = new Promise<TotpSetup>((done) => { resolve = done; });
  return { promise, resolve };
}

function renderPage(page: ReactElement, path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true, refetchOnReconnect: true } },
  });
  return render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <ToastProvider>
          <MemoryRouter initialEntries={[path]}>
            <LogoutBoundary onLoggedOut={() => {}}>{page}</LogoutBoundary>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  setApi(realApi);
});

it('首次设置切换到两步验证后只生成一次，显式重开才更换密钥', async () => {
  let changedPassword = false;
  const start = vi.fn()
    .mockResolvedValueOnce(setup('FIRSTSETUPKEY'))
    .mockResolvedValueOnce(setup('SECONDSETUPKEY'));
  const enable = vi.fn(async () => ({ recoveryCodes: ['RECOVERYCODE'] }));
  setApi({
    ...realApi,
    getSession: async () => session({ mustChangePassword: !changedPassword, mustEnrollTotp: true }),
    changePassword: async () => { changedPassword = true; },
    setupTotp: start,
    enableTotp: enable,
  });

  renderPage(<SetupPage />, '/setup');
  const password = await screen.findByLabelText('当前密码');
  expect(start).not.toHaveBeenCalled();
  fireEvent.change(password, { target: { value: 'test-password' } });
  fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'next-test-password' } });
  fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'next-test-password' } });
  fireEvent.click(screen.getByRole('button', { name: '修改密码' }));
  expect(await screen.findByText('FIRSTSETUPKEY')).toBeInTheDocument();
  expect(start).toHaveBeenCalledTimes(1);

  const input = screen.getByLabelText('6 位验证码');
  fireEvent.change(input, { target: { value: '123' } });
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
  });
  expect(start).toHaveBeenCalledTimes(1);
  expect(input).toHaveValue('123');
  expect(screen.getByText('FIRSTSETUPKEY')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '重新生成二维码' }));
  expect(await screen.findByText('SECONDSETUPKEY')).toBeInTheDocument();
  expect(screen.queryByText('FIRSTSETUPKEY')).not.toBeInTheDocument();
  expect(screen.getByLabelText('6 位验证码')).toHaveValue('');
  expect(start).toHaveBeenCalledTimes(2);

  fireEvent.change(screen.getByLabelText('6 位验证码'), { target: { value: '123456' } });
  expect(await screen.findByText('RECOVERYCODE')).toBeInTheDocument();
  expect(screen.queryByText('SECONDSETUPKEY')).not.toBeInTheDocument();
  expect(enable).toHaveBeenCalledTimes(1);
  expect(enable).toHaveBeenCalledWith({ code: '123456' });
  expect(start).toHaveBeenCalledTimes(2);
});

it('账户设置取消后立即重开，等旧请求结束并只显示本次返回的密钥', async () => {
  const first = deferredSetup();
  const second = deferredSetup();
  const start = vi.fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockResolvedValueOnce(setup('THIRDOPENKEY'));
  setApi({
    ...realApi,
    getSession: async () => session(),
    listMySessions: async () => [],
    setupTotp: start,
  });

  renderPage(<AccountSettingsPage />, '/settings/account');
  const open = await screen.findByRole('button', { name: '开启' });
  fireEvent.click(open);
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(open);
  // 再取消一次排队中的打开请求，最终只应执行当前弹窗的请求。
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(open);
  expect(start).toHaveBeenCalledTimes(1);

  await act(async () => first.resolve(setup('FIRSTOPENKEY')));
  await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('FIRSTOPENKEY')).not.toBeInTheDocument();
  await act(async () => second.resolve(setup('SECONDOPENKEY')));
  expect(await screen.findByText('SECONDOPENKEY')).toBeInTheDocument();
  expect(start).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(open);
  expect(await screen.findByText('THIRDOPENKEY')).toBeInTheDocument();
  expect(screen.queryByText('SECONDOPENKEY')).not.toBeInTheDocument();
  expect(start).toHaveBeenCalledTimes(3);
});

it('演示模式同样为每次开始生成新的可复制种子', async () => {
  try {
    await mockApi.login({ username: 'newbie', password: 'mock' });
    await mockApi.changePassword({ current: 'mock', next: 'test-enrollment-password' });
    const first = await mockApi.setupTotp();
    const second = await mockApi.setupTotp();
    expect(first.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(second.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(first.secret).not.toEqual(second.secret);
    expect(new URL(second.otpauthUrl).searchParams.get('secret')).toBe(second.secret);
  } finally {
    window.__amtMock?.reset();
  }
});
