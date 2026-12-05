import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoginSession, SessionInfo, Settings, SystemInfo } from '@contract';
import { realApi, setApi } from '../../api';
import { ApiClientError } from '../../api/client';
import { ToastProvider } from '../../ui';
import { AccountSettingsPage } from './AccountSettingsPage';
import { SecuritySettingsPage } from './SecuritySettingsPage';
import { SystemSettingsPage } from './SystemSettingsPage';

function makeSession(overrides?: Partial<SessionInfo['user']>): SessionInfo {
  return {
    user: {
      id: 'u1',
      username: 'admin',
      displayName: 'Alex',
      role: 'admin',
      totpEnabled: false,
      mustChangePassword: false,
      mustEnrollTotp: false,
      ...overrides,
    },
    csrfToken: 'tok',
    idleTimeoutSec: 1800,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    server: { version: '0.1.0', https: true },
  };
}

function renderWithProviders(ui: React.ReactElement, initialPath = '/settings/account') {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route path="/settings/account" element={ui} />
            <Route path="/settings/security" element={ui} />
            <Route path="/settings/system" element={ui} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  setApi(realApi);
});

describe('Settings pages', () => {
  it('普通用户只看到「我的账户」标签，管理员看到全部三个标签', async () => {
    setApi({
      ...realApi,
      getSession: async () => makeSession({ role: 'viewer' }),
      listMySessions: async () => [],
    });

    renderWithProviders(<AccountSettingsPage />, '/settings/account');
    await waitFor(() => {
      expect(screen.getByText('没开')).toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: '我的账户' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '安全' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '系统' })).not.toBeInTheDocument();

    cleanup();

    setApi({
      ...realApi,
      getSession: async () => makeSession({ role: 'admin' }),
      listMySessions: async () => [],
    });

    renderWithProviders(<AccountSettingsPage />, '/settings/account');
    expect(await screen.findByRole('link', { name: '安全' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '我的账户' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '系统' })).toBeInTheDocument();
  });

  it('我的账户：改密码校验、提交成功清表单并刷新会话列表', async () => {
    const changePasswordSpy = vi.fn(async () => undefined);
    const listMySessionsSpy = vi.fn(async (): Promise<LoginSession[]> => [
      {
        id: 'ls-1',
        createdAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        ip: '198.51.100.50',
        userAgent: 'A'.repeat(70),
        current: true,
      },
      {
        id: 'ls-2',
        createdAt: new Date().toISOString(),
        lastSeenAt: new Date(Date.now() - 120_000).toISOString(),
        ip: '198.51.100.88',
        userAgent: 'Firefox',
        current: false,
      },
    ]);
    const revokeSpy = vi.fn(async () => undefined);

    setApi({
      ...realApi,
      getSession: async () => makeSession(),
      changePassword: changePasswordSpy,
      listMySessions: listMySessionsSpy,
      revokeMySession: revokeSpy,
    });

    renderWithProviders(<AccountSettingsPage />, '/settings/account');

    expect(await screen.findByText(`${'A'.repeat(60)}…`)).toHaveAttribute('title', 'A'.repeat(70));
    expect(screen.getByText(/30 分钟不操作自动退出 · 这次登录 .* 到期/)).toBeInTheDocument();
    expect(screen.getByText('这一个')).toBeInTheDocument();

    // 两次密码不一致
    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'mock' } });
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'new-pass-1234' } });
    fireEvent.change(screen.getByLabelText('再输一次'), { target: { value: 'different-1234' } });
    fireEvent.click(screen.getByRole('button', { name: '改密码' }));

    expect(screen.getByText('两次输入的新密码不一致。')).toBeInTheDocument();
    expect(changePasswordSpy).not.toHaveBeenCalled();

    // 修正后提交
    fireEvent.change(screen.getByLabelText('再输一次'), { target: { value: 'new-pass-1234' } });
    fireEvent.click(screen.getByRole('button', { name: '改密码' }));

    await waitFor(() => {
      expect(changePasswordSpy).toHaveBeenCalledWith({
        current: 'mock',
        next: 'new-pass-1234',
      });
    });

    expect(await screen.findByText('密码改了。其他地方的登录都已退出。')).toBeInTheDocument();
    expect((screen.getByLabelText('当前密码') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('新密码') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('再输一次') as HTMLInputElement).value).toBe('');
    expect(listMySessionsSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    // 退出另一台设备
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    await waitFor(() => {
      expect(revokeSpy).toHaveBeenCalledWith('ls-2');
    });
  });

  it('我的账户：开启与关闭两步验证弹窗流程', async () => {
    let totpOn = false;
    setApi({
      ...realApi,
      getSession: async () => makeSession({ totpEnabled: totpOn }),
      listMySessions: async () => [],
      setupTotp: async () => ({
        otpauthUrl: 'otpauth://totp/AMT:admin?secret=SECRETKEY',
        secret: 'SECRETKEY',
        qrSvg: '<svg><rect width="10" height="10"/></svg>',
      }),
      enableTotp: async () => {
        totpOn = true;
        return { recoveryCodes: ['CODE-1111', 'CODE-2222'] };
      },
      disableTotp: async ({ code }) => {
        if (code === '000000') {
          throw new ApiClientError(409, {
            error: 'totp_required',
            message: '系统要求所有用户开启两步验证，无法关闭。',
          });
        }
        totpOn = false;
      },
    });

    renderWithProviders(<AccountSettingsPage />, '/settings/account');

    expect(await screen.findByText('没开')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '开启' }));

    expect(await screen.findByText('SECRETKEY')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('验证器里的六位数字'), { target: { value: '123456' } });

    expect(await screen.findByText('恢复码离开这个页面就再也看不到了。')).toBeInTheDocument();
    expect(screen.getByText('CODE-1111')).toBeInTheDocument();
    const finishBtn = screen.getByRole('button', { name: '完成' });
    expect(finishBtn).toBeDisabled();

    fireEvent.click(screen.getByLabelText('我已经把恢复码存好了'));
    expect(finishBtn).toBeEnabled();
    fireEvent.click(finishBtn);

    expect(await screen.findByText('已开')).toBeInTheDocument();

    // 关闭两步验证：先触发服务端错误，再正常关闭
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('当前密码'), { target: { value: 'mock' } });
    fireEvent.change(within(dialog).getByLabelText('验证码'), { target: { value: '000000' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭两步验证' }));

    expect(
      await within(dialog).findByText('系统要求所有用户开启两步验证，无法关闭。'),
    ).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText('验证码'), { target: { value: '654321' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭两步验证' }));

    expect(await screen.findByText('已关闭两步验证。')).toBeInTheDocument();
    expect(await screen.findByText('没开')).toBeInTheDocument();
  });

  it('安全设置：保存后用返回值回填并提示变化字段，支持校验错误与测试通知', async () => {
    const initial: Settings = {
      idleTimeoutMin: 30,
      maxSessionHours: 12,
      maxLoginFailures: 5,
      lockoutMin: 15,
      requireTotp: false,
      defaultDesktopQuality: 'color64k',
      notifyWebhookUrl: '',
    };

    setApi({
      ...realApi,
      getSession: async () => makeSession(),
      getSettings: async () => initial,
      updateSettings: async (input) => {
        if (input.maxLoginFailures === 99) {
          throw new ApiClientError(422, {
            error: 'validation',
            message: '表单里有字段没填好。',
            fields: { maxLoginFailures: '不能大于 20。' },
          });
        }
        return {
          ...initial,
          ...input,
          idleTimeoutMin: 5,
          requireTotp: true,
          defaultDesktopQuality: 'gray',
        };
      },
      testWebhook: async () => ({ ok: false, message: '还没填写通知地址。' }),
    });

    renderWithProviders(<SecuritySettingsPage />, '/settings/security');

    const idleInput = (await screen.findByLabelText('无操作多久自动退出（分钟）')) as HTMLInputElement;
    expect(idleInput.value).toBe('30');

    // 先触发字段校验错误
    fireEvent.change(screen.getByLabelText('连续输错几次锁定'), { target: { value: '99' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('不能大于 20。')).toBeInTheDocument();

    // 修正后保存，服务端调整了 idleTimeoutMin / requireTotp / defaultDesktopQuality
    fireEvent.change(screen.getByLabelText('连续输错几次锁定'), { target: { value: '5' } });
    fireEvent.change(idleInput, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('已保存。')).toBeInTheDocument();
    expect(idleInput.value).toBe('5');
    expect(screen.getByText('保存后是 5')).toBeInTheDocument();
    expect(screen.getByText('保存后是 开')).toBeInTheDocument();
    expect(screen.getByText('保存后是 灰度')).toBeInTheDocument();

    // 发一条测试
    fireEvent.click(screen.getByRole('button', { name: '发一条测试' }));
    expect(await screen.findByText('还没填写通知地址。')).toBeInTheDocument();
  });

  it('系统设置：只读展示系统信息与配置文件提示', async () => {
    const sys: SystemInfo = {
      version: '1.2.3',
      startedAt: new Date().toISOString(),
      listen: '198.51.100.28:3010',
      https: false,
      allowedTargets: ['198.51.100.0/24', '10.0.0.10'],
      dataDir: '/var/lib/amt-console',
    };

    setApi({
      ...realApi,
      getSession: async () => makeSession(),
      getSystem: async () => sys,
    });

    renderWithProviders(<SystemSettingsPage />, '/settings/system');

    expect(await screen.findByText('1.2.3')).toBeInTheDocument();
    expect(screen.getByText('198.51.100.28:3010')).toBeInTheDocument();
    expect(screen.getByText('否')).toBeInTheDocument();
    expect(screen.getByText('198.51.100.0/24')).toBeInTheDocument();
    expect(screen.getByText('10.0.0.10')).toBeInTheDocument();
    expect(screen.getByText('/var/lib/amt-console')).toBeInTheDocument();
    expect(
      screen.getByText('允许连接的地址写在服务器的配置文件里，网页上改不了。'),
    ).toBeInTheDocument();
  });
});
