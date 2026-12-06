import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ActiveSession,
  AmtSdk,
  CloseInfo,
  DesktopSession,
  Device,
  DeviceDetail,
  LinkState,
  MediaSession,
  SessionInfo,
  Settings,
  TerminalSession,
} from '@contract';
import { realApi, setApi } from '../api';
import { ApiClientError, apiFetch, setCsrfToken } from '../api/client';
import { AuditPage } from '../pages/Audit/AuditPage';
import { DeviceDesktopPage } from '../pages/DeviceDesktop/DeviceDesktopPage';
import { DeviceOverviewPage } from '../pages/DeviceOverview/DeviceOverviewPage';
import { DeviceTerminalPage } from '../pages/DeviceTerminal/DeviceTerminalPage';
import { DevicesRedirectPage } from '../pages/Devices/DevicesRedirectPage';
import { LoginPage } from '../pages/Login/LoginPage';
import { SecuritySettingsPage } from '../pages/Settings/SecuritySettingsPage';
import { EnableTotpDialog } from '../pages/Settings/TotpDialogs';
import { setSdk } from '../sdk';
import { ToastProvider } from '../ui';
import { ActivityTracker } from './ActivityTracker';
import { DeviceFormDialog } from './DeviceFormDialog';
import { ReauthDialog } from './ReauthDialog';
import { DEVICES_QUERY_KEY } from './devices';
import { SESSION_QUERY_KEY } from './session';
import { cancelAllPowerPolls, usePowerAction } from './usePowerAction';

function makeSession(overrides?: Partial<SessionInfo['user']>): SessionInfo {
  return {
    user: {
      id: 'u1',
      username: 'admin',
      displayName: 'Alex',
      role: 'admin',
      totpEnabled: true,
      mustChangePassword: false,
      mustEnrollTotp: false,
      ...overrides,
    },
    csrfToken: 'csrf-tok',
    idleTimeoutSec: 1800,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    server: { version: '0.1.0', https: false },
  };
}

function makeDevice(overrides?: Partial<DeviceDetail>): DeviceDetail {
  return {
    id: 'dev-a',
    name: 'A 主机',
    note: '',
    host: '198.51.100.10',
    port: 16992,
    tls: false,
    amtUser: 'admin',
    hasPassword: true,
    reachable: true,
    power: { state: 'on', checkedAt: new Date().toISOString() },
    amtVersion: '12.0.94',
    activeSessions: [],
    lastConnectedAt: null,
    createdAt: new Date().toISOString(),
    availablePowerActions: ['reset', 'off-soft'],
    overview: null,
    overviewError: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cancelAllPowerPolls();
  setCsrfToken(null);
  cleanup();
  setApi(realApi);
});

describe('review regressions', () => {
  it('第 1 条：删掉排序第一的设备后直接落到下一台概览，不出现「没有这台设备。」', async () => {
    let devices: DeviceDetail[] = [
      makeDevice({ id: 'dev-1', name: '实验室主机', host: '198.51.100.19' }),
      makeDevice({ id: 'dev-2', name: '工作站 B', host: '198.51.100.20' }),
    ];

    setApi({
      ...realApi,
      getSession: async () => makeSession(),
      listDevices: async () => devices,
      getDevice: async (id) => {
        const found = devices.find((d) => d.id === id);
        if (!found) {
          throw new ApiClientError(404, { error: 'not_found', message: '没有这台设备。' });
        }
        return found;
      },
      deleteDevice: async (id) => {
        devices = devices.filter((d) => d.id !== id);
      },
      listAudit: async () => ({ items: [], page: 1, pageSize: 5, total: 0 }),
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData<Device[]>(DEVICES_QUERY_KEY, devices);

    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/devices/dev-1/overview']}>
            <Routes>
              <Route path="/devices" element={<DevicesRedirectPage />} />
              <Route path="/devices/:id/overview" element={<DeviceOverviewPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('heading', { name: '实验室主机' })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '删除设备' }));
    const dialog = await screen.findByRole('dialog', { name: '删除设备：实验室主机' });
    fireEvent.change(within(dialog).getByLabelText('输入设备名称确认'), {
      target: { value: '实验室主机' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '删除设备' }));

    expect(await screen.findByRole('heading', { name: '工作站 B' })).toBeInTheDocument();
    expect(screen.queryByText('找不到这台设备')).not.toBeInTheDocument();
  });

  it('第 2 条与第 4 条：刷新失败保留远程桌面连接并显示提示条，桌面断开后已挂载镜像仍可卸载', async () => {
    let failGetDevice = false;
    let desktopStateCb: ((s: LinkState, info?: CloseInfo) => void) | null = null;
    const desktopCloseSpy = vi.fn(() => {
      desktopStateCb?.('closed', { reason: 'user', message: '已断开。' });
    });
    const mediaCloseSpy = vi.fn();

    const fakeDesktop: DesktopSession = {
      state: 'connected',
      quality: 'color64k',
      viewOnly: false,
      onState(cb) {
        desktopStateCb = cb;
        cb('connected');
        return () => {
          desktopStateCb = null;
        };
      },
      onStats() {
        return () => undefined;
      },
      submitConsentCode: vi.fn(),
      cancelConsent: vi.fn(),
      sendCtrlAltDel: vi.fn(),
      sendKeys: vi.fn(),
      typeText: vi.fn(),
      setQuality: vi.fn(),
      setViewOnly: vi.fn(),
      screenshot: vi.fn(async () => new Blob()),
      close: desktopCloseSpy,
    };

    const fakeMedia: MediaSession = {
      state: 'connected',
      onState(cb) {
        cb('connected');
        return () => undefined;
      },
      onStats() {
        return () => undefined;
      },
      close: mediaCloseSpy,
    };

    const fakeSdk: AmtSdk = {
      openDesktop: vi.fn(() => fakeDesktop),
      openTerminal: vi.fn() as unknown as AmtSdk['openTerminal'],
      mountMedia: vi.fn(() => fakeMedia),
    };
    setSdk(fakeSdk);

    setApi({
      ...realApi,
      getSession: async () => makeSession(),
      getDevice: async () => {
        if (failGetDevice) {
          throw new ApiClientError(502, { error: 'internal', message: '连不上后端。' });
        }
        return makeDevice({ id: 'dev-lab', name: '实验室主机' });
      },
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/devices/dev-lab/desktop']}>
            <Routes>
              <Route path="/devices/:id/desktop" element={<DeviceDesktopPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('已连接')).toBeInTheDocument();

    // 第 2 条：模拟一次刷新失败
    failGetDevice = true;
    await act(async () => {
      await qc.refetchQueries({ queryKey: ['device', 'dev-lab'] });
    });

    expect(await screen.findByText(/设备刷新失败，当前显示 .*的数据/)).toBeInTheDocument();
    expect(desktopCloseSpy).not.toHaveBeenCalled();

    // 恢复正常后再试一次，提示条消失
    failGetDevice = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(screen.queryByText(/设备刷新失败/)).not.toBeInTheDocument();
    });
    expect(desktopCloseSpy).not.toHaveBeenCalled();

    // 第 4 条：挂载镜像后断开远程桌面，卸载按钮依然可点
    fireEvent.click(screen.getByRole('button', { name: '挂载镜像' }));
    const mountDialog = await screen.findByRole('dialog', { name: '挂载镜像' });
    const fileInput = mountDialog.querySelector('input[type="file"]') as HTMLInputElement;
    const isoFile = new File(['iso'], 'boot.iso', { type: 'application/octet-stream' });
    fireEvent.change(fileInput, { target: { files: [isoFile] } });
    fireEvent.click(within(mountDialog).getByRole('button', { name: '挂载' }));

    const mediaBtn = await screen.findByRole('button', { name: /镜像已挂载/ });
    expect(mediaBtn).toBeEnabled();

    // 断开远程桌面
    fireEvent.click(screen.getByRole('button', { name: '断开' }));
    expect(await screen.findByText('已断开连接')).toBeInTheDocument();

    // 远程桌面断开后，「镜像已挂载」菜单仍可点并能卸载
    expect(mediaBtn).toBeEnabled();
    fireEvent.click(mediaBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: '卸载' }));
    expect(mediaCloseSpy).toHaveBeenCalledTimes(1);
  });

  it('第 3 条：availablePowerActions 没有 on 时，概览/远程桌面/串口终端三处均不显示「开机」', async () => {
    const offWithoutOn = makeDevice({
      id: 'dev-off',
      name: '关机测试机',
      power: { state: 'off', checkedAt: new Date().toISOString() },
      availablePowerActions: ['on-bios'],
    });

    const fakeTerm: TerminalSession = {
      state: 'connecting',
      onState(cb) {
        cb('connecting');
        return () => undefined;
      },
      onStats: () => () => undefined,
      sendKeys: vi.fn(),
      typeText: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
    };
    setSdk({
      openDesktop: vi.fn() as unknown as AmtSdk['openDesktop'],
      openTerminal: vi.fn(() => fakeTerm),
      mountMedia: vi.fn() as unknown as AmtSdk['mountMedia'],
    });
    setApi({
      ...realApi,
      getSession: async () => makeSession(),
      getDevice: async () => offWithoutOn,
      listAudit: async () => ({ items: [], page: 1, pageSize: 5, total: 0 }),
    });

    for (const [path, element] of [
      ['/devices/dev-off/overview', <DeviceOverviewPage />],
      ['/devices/dev-off/desktop', <DeviceDesktopPage />],
      ['/devices/dev-off/terminal', <DeviceTerminalPage />],
    ] as const) {
      cleanup();
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <ToastProvider>
            <MemoryRouter initialEntries={[path]}>
              <Routes>
                <Route path="/devices/:id/overview" element={element} />
                <Route path="/devices/:id/desktop" element={element} />
                <Route path="/devices/:id/terminal" element={element} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );

      expect(await screen.findByRole('heading', { name: '关机测试机' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '开机' })).not.toBeInTheDocument();
    }
  });

  it('第 5 条：403 reauth_required 弹全站验证弹窗，验证后自动重发，取消则保留表单不添加', async () => {
    let needReauth = true;
    const createCalls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/devices') {
        if (needReauth) {
          return new Response(
            JSON.stringify({ error: 'reauth_required', message: '这一步要再验证一次身份。' }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        }
        createCalls.push(url);
        return new Response(JSON.stringify(makeDevice({ id: 'dev-new', name: '新设备' })), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/devices/dev-new/test') {
        return new Response(JSON.stringify({ ok: true, message: '连接成功。' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(null, { status: 204 });
    });

    const reauthSpy = vi.fn(async (input: { password: string; code?: string }) => {
      if (input.password !== 'mock' || input.code !== '123456') {
        throw new ApiClientError(401, { error: 'bad_code', message: '验证码不对。' });
      }
      needReauth = false;
    });

    setApi({
      ...realApi,
      reauth: reauthSpy,
      createDevice: (body) => apiFetch<Device>('/api/devices', { method: 'POST', body }),
      testDevice: (id) =>
        apiFetch(`/api/devices/${encodeURIComponent(id)}/test`, { method: 'POST' }),
    });

    const onClose = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/devices']}>
            <DeviceFormDialog open onClose={onClose} />
            <ReauthDialog />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );

    const formDialog = screen.getByRole('dialog', { name: '添加设备' });
    fireEvent.change(within(formDialog).getByLabelText('名称'), { target: { value: '新设备' } });
    fireEvent.change(within(formDialog).getByLabelText('AMT 地址'), {
      target: { value: '198.51.100.99' },
    });
    fireEvent.change(within(formDialog).getByLabelText('AMT 密码'), { target: { value: 'mock' } });

    // 先点添加 → 触发再验证弹窗 → 点取消，表单保留且未创建
    fireEvent.click(within(formDialog).getByRole('button', { name: '添加' }));
    const reauthModal1 = await screen.findByRole('dialog', { name: '请重新验证身份' });
    fireEvent.click(within(reauthModal1).getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '请重新验证身份' })).not.toBeInTheDocument();
      expect(within(formDialog).getByRole('button', { name: '添加' })).toBeEnabled();
    });
    expect(createCalls).toHaveLength(0);
    expect((within(formDialog).getByLabelText('名称') as HTMLInputElement).value).toBe('新设备');

    // 再点添加 → 输入错误验证码看提示 → 输入正确后自动重发并成功
    fireEvent.click(within(formDialog).getByRole('button', { name: '添加' }));
    const reauthModal2 = await screen.findByRole('dialog', { name: '请重新验证身份' });
    fireEvent.change(within(reauthModal2).getByLabelText('密码'), { target: { value: 'mock' } });
    fireEvent.change(within(reauthModal2).getByLabelText('6 位验证码'), {
      target: { value: '000000' },
    });
    fireEvent.click(within(reauthModal2).getByRole('button', { name: '验证' }));
    expect(await within(reauthModal2).findByText('验证码错误')).toBeInTheDocument();

    fireEvent.change(within(reauthModal2).getByLabelText('6 位验证码'), {
      target: { value: '123456' },
    });
    fireEvent.click(within(reauthModal2).getByRole('button', { name: '验证' }));

    await waitFor(() => {
      expect(createCalls).toHaveLength(1);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('第 6 条：电源动作后的轮询调用 getDevice 不带 fresh', async () => {
    vi.useFakeTimers();
    const getDeviceSpy = vi.fn(async () =>
      makeDevice({ id: 'dev-1', power: { state: 'off', checkedAt: new Date().toISOString() } }),
    );
    setApi({
      ...realApi,
      sendPower: async () => ({ accepted: true }),
      getDevice: getDeviceSpy,
    });

    function Harness() {
      const { executePower } = usePowerAction();
      return (
        <button
          type="button"
          onClick={() => void executePower(makeDevice({ id: 'dev-1' }), 'off-soft')}
        >
          关机
        </button>
      );
    }

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <Harness />
        </ToastProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '关机' }));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });

    expect(getDeviceSpy).toHaveBeenCalledWith('dev-1');
  });

  it('第 8 条：设置里开启两步验证的恢复码弹窗，未勾选前按 Esc 和点遮罩都不能关闭', async () => {
    setApi({
      ...realApi,
      setupTotp: async () => ({
        otpauthUrl: 'otpauth://totp/AMT:admin?secret=ABC',
        secret: 'ABC',
        qrSvg: '<svg />',
      }),
      enableTotp: async () => ({ recoveryCodes: ['REC-1111', 'REC-2222'] }),
      getSession: async () => makeSession({ totpEnabled: true }),
    });

    const onClose = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <EnableTotpDialog open onClose={onClose} />
        </ToastProvider>
      </QueryClientProvider>,
    );

    const codeInput = await screen.findByLabelText('6 位验证码');
    fireEvent.change(codeInput, { target: { value: '123456' } });

    const recoveryDialog = await screen.findByRole('dialog', { name: '恢复码' });
    fireEvent.keyDown(recoveryDialog, { key: 'Escape' });
    fireEvent.click(recoveryDialog.parentElement!);

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '恢复码' })).toBeInTheDocument();

    fireEvent.click(within(recoveryDialog).getByLabelText('我已妥善保存恢复码'));
    fireEvent.click(within(recoveryDialog).getByRole('button', { name: '完成' }));
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('第 10、11 条：登录页仅请求一次 getSession，且 429 rate_limited 倒计时并禁用按钮', async () => {
    const getSessionSpy = vi.fn(async () => {
      throw new ApiClientError(401, { error: 'unauthenticated', message: '未登录。' });
    });
    setApi({
      ...realApi,
      getSession: getSessionSpy,
      login: async () => {
        throw new ApiClientError(429, {
          error: 'rate_limited',
          message: '请求太频繁，请稍后再试。',
          retryAfterSec: 12,
        });
      },
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/login']}>
          <LoginPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(getSessionSpy).toHaveBeenCalledTimes(1);
    });

    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'ratelimit' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'mock' } });
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));

    expect(await screen.findByText(/请求太频繁.*12 秒后再试/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下一步' })).toBeDisabled();
    expect(getSessionSpy).toHaveBeenCalledTimes(1);
  });

  it('第 12、18、20 条：操作记录含 advanced.op、空 ip 不显示多余分隔符、清单读不到提示', async () => {
    const sessions: ActiveSession[] = [
      {
        id: 's1',
        kind: 'desktop',
        user: 'admin',
        deviceId: 'dev-1',
        deviceName: '实验室主机',
        since: new Date(Date.now() - 120_000).toISOString(),
        ip: '',
      },
    ];

    setApi({
      ...realApi,
      getSession: async () => makeSession({ role: 'admin' }),
      listActiveSessions: async () => sessions,
      listUsers: async () => {
        throw new ApiClientError(502, { error: 'internal', message: '读不到' });
      },
      listDevices: async () => {
        throw new ApiClientError(502, { error: 'internal', message: '读不到' });
      },
      listAudit: async () => ({ items: [], page: 1, pageSize: 15, total: 0 }),
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/audit']}>
            <AuditPage />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText('列表加载失败')).toHaveLength(2);
    });
    const durationEl = screen.getByText(/已连 2 分钟/);
    expect(durationEl.textContent).not.toContain('·');

    const typeSelect = screen.getByLabelText('类型') as HTMLSelectElement;
    const deviceChangeOpt = Array.from(typeSelect.options).find((o) => o.text === '设备变更');
    expect(deviceChangeOpt?.value).toBe('device.create,device.update,device.delete,advanced.op');
  });

  it('第 13 条：设置 › 安全在数据到达前只显示 Skeleton，不闪现默认值', async () => {
    let resolveSettings!: (s: Settings) => void;
    const pendingPromise = new Promise<Settings>((resolve) => {
      resolveSettings = resolve;
    });

    setApi({
      ...realApi,
      getSession: async () => makeSession(),
      getSettings: () => pendingPromise,
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/settings/security']}>
            <SecuritySettingsPage />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );

    expect(screen.queryByLabelText('闲置自动退出（分钟）')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('远程桌面默认画质')).not.toBeInTheDocument();

    act(() => {
      resolveSettings({
        idleTimeoutMin: 45,
        maxSessionHours: 8,
        maxLoginFailures: 4,
        lockoutMin: 20,
        requireTotp: true,
        defaultDesktopQuality: 'gray',
        notifyWebhookUrl: '',
      });
    });

    const idleInput = (await screen.findByLabelText('闲置自动退出（分钟）')) as HTMLInputElement;
    expect(idleInput.value).toBe('45');
    expect((screen.getByLabelText('远程桌面默认画质') as HTMLSelectElement).value).toBe('gray');
  });

  it('第 19 条：ActivityTracker 闲置 3 分钟调 0 次，周期点击 3 分钟调 2-3 次，页面隐藏不调', async () => {
    vi.useFakeTimers();
    const touchSpy = vi.fn(async () => undefined);
    setApi({
      ...realApi,
      touchSession: touchSpy,
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    qc.setQueryData(SESSION_QUERY_KEY, makeSession());

    render(
      <QueryClientProvider client={qc}>
        <ActivityTracker>
          <button type="button">操作按钮</button>
        </ActivityTracker>
      </QueryClientProvider>,
    );

    // 1. 闲置 3 分钟：0 次
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(touchSpy).toHaveBeenCalledTimes(0);

    // 2. 每隔 35 秒点一下，持续 3 分钟（180 秒）：应调用 2~3 次（精确 3 次），不会每秒一次
    const btn = screen.getByRole('button', { name: '操作按钮' });
    for (let elapsed = 0; elapsed < 180_000; elapsed += 35_000) {
      fireEvent.pointerDown(btn);
      const step = Math.min(35_000, 180_000 - elapsed);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(step);
      });
    }
    expect(touchSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(touchSpy.mock.calls.length).toBeLessThanOrEqual(3);

    // 3. 页面隐藏时不调用
    const prevCount = touchSpy.mock.calls.length;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    fireEvent.keyDown(btn, { key: 'Enter' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(touchSpy).toHaveBeenCalledTimes(prevCount);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
  });
});
