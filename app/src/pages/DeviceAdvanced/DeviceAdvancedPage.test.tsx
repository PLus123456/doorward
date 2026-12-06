import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import type { DeviceDetail, SessionInfo } from '@contract';
import { realApi, setApi } from '../../api';
import { setLegacyPlaceholder } from '../../sdk';
import { MOCK_LEGACY_PLACEHOLDER } from '../../sdk/mock';
import { ToastProvider } from '../../ui';
import { DeviceAdvancedPage } from './DeviceAdvancedPage';
import { DeviceAdvancedPanelPage } from './DeviceAdvancedPanelPage';
import { ADVANCED_PANEL_GROUPS, findAdvancedPanel } from './panels';

const mockAdminSession: SessionInfo = {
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
  availablePowerActions: ['on', 'reset', 'off-soft'],
  overview: null,
  overviewError: null,
};

function renderAdvancedRoute(initialPath: string) {
  setApi({
    ...realApi,
    getSession: async () => mockAdminSession,
    getDevice: async () => mockDevice,
  });

  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route path="/devices/:id/advanced" element={<DeviceAdvancedPage />} />
            <Route path="/devices/:id/advanced/:panel" element={<DeviceAdvancedPanelPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  setApi(realApi);
  setLegacyPlaceholder(null);
});

describe('DeviceAdvanced', () => {
  it('panels 导出 3 组共 11 项且支持精确查找', () => {
    expect(ADVANCED_PANEL_GROUPS).toHaveLength(3);
    const total = ADVANCED_PANEL_GROUPS.reduce((sum, g) => sum + g.items.length, 0);
    expect(total).toBe(11);

    expect(findAdvancedPanel('8')).toEqual({
      panel: 8,
      name: '网络设置',
      description: '有线与无线网卡配置',
    });
    expect(findAdvancedPanel('12')?.name).toBe('WS-Man 浏览器');
    expect(findAdvancedPanel('08')).toBeUndefined();
    expect(findAdvancedPanel('999')).toBeUndefined();
    expect(findAdvancedPanel(undefined)).toBeUndefined();
  });

  it('入口页渲染提示条与 3 组 11 项磁贴及正确链接', async () => {
    renderAdvancedRoute('/devices/dev-lab/advanced');

    expect(
      await screen.findByText(
        '以下为原版管理界面，直接修改 AMT 底层配置；误改可能导致无法连接该设备。',
      ),
    ).toBeInTheDocument();

    expect(screen.getByRole('heading', { name: '网络' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '安全' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '工具' })).toBeInTheDocument();

    for (const group of ADVANCED_PANEL_GROUPS) {
      for (const item of group.items) {
        const link = screen.getByRole('link', {
          name: new RegExp(`${item.name}.*${item.description}`),
        });
        expect(link).toHaveAttribute('href', `/devices/dev-lab/advanced/${item.panel}`);
      }
    }
  });

  it('子页在非 mock 模式下生成正确的 legacy iframe src 与 title', async () => {
    setLegacyPlaceholder(null);
    renderAdvancedRoute('/devices/dev-lab/advanced/8');

    const iframe = await screen.findByTitle('网络设置');
    expect(iframe.tagName).toBe('IFRAME');
    expect(iframe).toHaveAttribute('src', '/legacy/?device=dev-lab&panel=8&embed=1');

    const activeTab = await screen.findByRole('link', { name: '高级', current: 'page' });
    expect(activeTab).toHaveAttribute('href', '/devices/dev-lab/advanced');

    const advancedLinks = screen.getAllByRole('link', { name: '高级' });
    expect(advancedLinks.length).toBe(2);
    for (const link of advancedLinks) {
      expect(link).toHaveAttribute('href', '/devices/dev-lab/advanced');
    }
    expect(screen.getByRole('heading', { name: '网络设置' })).toBeInTheDocument();
  });

  it('子页在 mock 模式下显示占位面板而不渲染 iframe', async () => {
    setLegacyPlaceholder(MOCK_LEGACY_PLACEHOLDER);
    renderAdvancedRoute('/devices/dev-lab/advanced/17');

    expect(await screen.findByText(MOCK_LEGACY_PLACEHOLDER)).toBeInTheDocument();
    expect(screen.queryByTitle('互联网设置')).not.toBeInTheDocument();
  });

  it('子页找不到合法 panel 号时显示空状态和返回按钮', async () => {
    renderAdvancedRoute('/devices/dev-lab/advanced/999');

    expect(await screen.findByText('找不到该高级设置项')).toBeInTheDocument();
    const backBtn = screen.getByRole('link', { name: '返回高级' });
    expect(backBtn).toHaveAttribute('href', '/devices/dev-lab/advanced');
  });
});
