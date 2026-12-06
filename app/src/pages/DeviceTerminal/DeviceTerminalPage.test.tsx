import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AmtSdk,
  CloseInfo,
  DeviceDetail,
  LinkState,
  LinkStats,
  SessionInfo,
  TerminalSession,
} from '@contract';
import { realApi, setApi } from '../../api';
import { setSdk } from '../../sdk';
import { ToastProvider } from '../../ui';
import { DeviceTerminalPage } from './DeviceTerminalPage';

const mockSession: SessionInfo = {
  user: {
    id: 'u1',
    username: 'admin',
    displayName: 'Alex',
    role: 'admin',
    totpEnabled: true,
    mustChangePassword: false,
    mustEnrollTotp: false,
  },
  csrfToken: 'tok',
  idleTimeoutSec: 1800,
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  server: { version: '0.1.0', https: false },
};

function makeDevice(powerState: DeviceDetail['power']['state']): DeviceDetail {
  return {
    id: 'dev-lab',
    name: '实验室主机',
    note: '',
    host: '198.51.100.19',
    port: 16992,
    tls: false,
    amtUser: 'admin',
    hasPassword: true,
    reachable: true,
    power: { state: powerState, checkedAt: new Date().toISOString() },
    amtVersion: '12.0.94',
    activeSessions: [],
    lastConnectedAt: null,
    createdAt: new Date().toISOString(),
    availablePowerActions: ['on', 'reset', 'off-soft'],
    overview: null,
    overviewError: null,
  };
}

afterEach(() => {
  cleanup();
  setApi(realApi);
});

describe('DeviceTerminalPage', () => {
  it('已开机设备自动连接、发送按键与粘贴、显示流量统计，切离时关闭会话', async () => {
    let stateCb: ((s: LinkState, info?: CloseInfo) => void) | null = null;
    let statsCb: ((s: LinkStats) => void) | null = null;
    const sendKeysSpy = vi.fn();
    const typeTextSpy = vi.fn();
    const focusSpy = vi.fn();
    const closeSpy = vi.fn(() => {
      stateCb?.('closed', { reason: 'user', message: '已断开。' });
    });

    const fakeSession: TerminalSession = {
      state: 'connected',
      onState(cb) {
        stateCb = cb;
        cb('connected');
        return () => {
          stateCb = null;
        };
      },
      onStats(cb) {
        statsCb = cb;
        return () => {
          statsCb = null;
        };
      },
      sendKeys: sendKeysSpy,
      typeText: typeTextSpy,
      focus: focusSpy,
      close: closeSpy,
    };

    const openTerminalSpy = vi.fn(() => fakeSession);
    const fakeSdk: AmtSdk = {
      openDesktop: vi.fn() as unknown as AmtSdk['openDesktop'],
      openTerminal: openTerminalSpy,
      mountMedia: vi.fn() as unknown as AmtSdk['mountMedia'],
    };
    setSdk(fakeSdk);

    setApi({
      ...realApi,
      getSession: async () => mockSession,
      getDevice: async () => makeDevice('on'),
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/devices/dev-lab/terminal']}>
            <Routes>
              <Route path="/devices/:id/terminal" element={<DeviceTerminalPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Ctrl+C' })).toBeEnabled();
    });
    expect(openTerminalSpy).toHaveBeenCalledTimes(1);

    const region = screen.getByRole('region', { name: '串口终端' });
    fireEvent.click(region);
    expect(focusSpy).toHaveBeenCalledTimes(1);

    act(() => {
      statsCb?.({ connectedMs: 65_000, bytesIn: 2048, bytesOut: 512 });
    });
    expect(screen.getByText('已连 00:01:05 · 收 2.0 KB · 发 0.5 KB')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Ctrl+C' }));
    expect(sendKeysSpy).toHaveBeenCalledWith('ctrl+c');

    fireEvent.click(screen.getByRole('button', { name: '特殊按键' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'F10' }));
    expect(sendKeysSpy).toHaveBeenCalledWith('f10');

    fireEvent.click(screen.getByRole('button', { name: '粘贴文字' }));
    fireEvent.change(screen.getByLabelText('发送内容'), { target: { value: 'ls -la' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(typeTextSpy).toHaveBeenCalledWith('ls -la');

    expect(closeSpy).not.toHaveBeenCalled();
    unmount();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('关机状态不自动连接，提示开机或仍然连接并禁用工具条按钮', async () => {
    const fakeSession: TerminalSession = {
      state: 'connecting',
      onState(cb) {
        cb('connecting');
        return () => undefined;
      },
      onStats() {
        return () => undefined;
      },
      sendKeys: vi.fn(),
      typeText: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
    };

    const openTerminalSpy = vi.fn(() => fakeSession);
    setSdk({
      openDesktop: vi.fn() as unknown as AmtSdk['openDesktop'],
      openTerminal: openTerminalSpy,
      mountMedia: vi.fn() as unknown as AmtSdk['mountMedia'],
    });

    setApi({
      ...realApi,
      getSession: async () => mockSession,
      getDevice: async () => makeDevice('off'),
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/devices/dev-lab/terminal']}>
            <Routes>
              <Route path="/devices/:id/terminal" element={<DeviceTerminalPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('设备当前已关机，暂无输出')).toBeInTheDocument();
    expect(openTerminalSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Ctrl+C' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '断开' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '仍然连接' }));
    expect(openTerminalSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText('正在连接…')).toBeInTheDocument();
  });
});
