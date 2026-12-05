import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AmtSdk, DesktopSession, DeviceDetail, SessionInfo } from '@contract';
import { setApi } from '../../api';
import { realApi } from '../../api';
import { setSdk } from '../../sdk';
import { ToastProvider } from '../../ui';
import { DeviceDesktopPage } from './DeviceDesktopPage';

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

const mockDevice: DeviceDetail = {
  id: 'dev-lab',
  name: '实验室主机',
  note: '',
  host: '198.51.100.19',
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
};

afterEach(() => {
  cleanup();
  setApi(realApi);
});

describe('DeviceDesktopPage', () => {
  it('切离远程桌面页面时关闭旧连接（调用 close）', async () => {
    const closeSpy = vi.fn();
    const fakeSession: DesktopSession = {
      state: 'connected',
      quality: 'color64k',
      viewOnly: false,
      onState(cb) {
        cb('connected');
        return () => undefined;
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
      close: closeSpy,
    };

    const openDesktopSpy = vi.fn(() => fakeSession);
    const fakeSdk: AmtSdk = {
      openDesktop: openDesktopSpy,
      openTerminal: vi.fn() as unknown as AmtSdk['openTerminal'],
      mountMedia: vi.fn() as unknown as AmtSdk['mountMedia'],
    };
    setSdk(fakeSdk);

    setApi({
      ...realApi,
      getSession: async () => mockSession,
      getDevice: async () => mockDevice,
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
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

    await waitFor(() => {
      expect(openDesktopSpy).toHaveBeenCalledTimes(1);
    });
    expect(closeSpy).not.toHaveBeenCalled();

    unmount();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
