import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import type { Device, SessionInfo } from '@contract';
import { realApi, setApi } from '../api';
import { ToastProvider } from '../ui';
import { LogoutBoundary } from './LogoutBoundary';
import { Rail } from './Rail';
import { computeViewportMode } from './useViewportMode';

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

const mockDevices: Device[] = [
  {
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
  },
];

function setWindowSize(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
}

function renderRail() {
  setApi({
    ...realApi,
    getSession: async () => mockAdminSession,
    listDevices: async () => mockDevices,
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <LogoutBoundary onLoggedOut={() => {}}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/devices/dev-lab/overview']}>
            <Rail />
          </MemoryRouter>
        </ToastProvider>
      </LogoutBoundary>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  setApi(realApi);
  setWindowSize(1440, 900);
});

describe('useViewportMode & Rail responsive behavior', () => {
  it('按宽度与宽高比准确识别宽屏、近 1:1 / 三星折叠屏内屏、手机竖屏与折叠屏外屏', () => {
    expect(computeViewportMode(1920, 1080)).toBe('wide');
    expect(computeViewportMode(1440, 900)).toBe('wide');
    expect(computeViewportMode(1280, 800)).toBe('wide');

    // 近 1:1 窗口、分屏、三星 Z Fold 展开态、平板 → compact
    expect(computeViewportMode(881, 875)).toBe('compact');
    expect(computeViewportMode(960, 900)).toBe('compact');
    expect(computeViewportMode(1200, 1050)).toBe('compact');
    expect(computeViewportMode(712, 842)).toBe('compact');
    expect(computeViewportMode(842, 712)).toBe('compact');
    expect(computeViewportMode(1104, 884)).toBe('compact');

    // 手机竖屏与三星 Z Fold 折叠外屏 → mobile
    expect(computeViewportMode(375, 812)).toBe('mobile');
    expect(computeViewportMode(344, 882)).toBe('mobile');
    expect(computeViewportMode(640, 900)).toBe('mobile');
  });

  it('宽屏默认常驻展开，点击「收起侧栏」切为窄条并支持再次固定', async () => {
    setWindowSize(1440, 900);
    renderRail();

    expect(await screen.findByText('实验室主机')).toBeInTheDocument();
    const aside = screen.getByRole('complementary');
    expect(aside).toHaveAttribute('data-rail-mode', 'docked');

    fireEvent.click(screen.getByRole('button', { name: '收起侧栏' }));
    expect(aside).toHaveAttribute('data-rail-mode', 'slim');
    expect(screen.queryByText('实验室主机')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '实验室主机（已开机）' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '固定侧栏' }));
    expect(aside).toHaveAttribute('data-rail-mode', 'docked');
    expect(screen.getByText('实验室主机')).toBeInTheDocument();
  });

  it('近 1:1 / 折叠屏内屏默认 56px 窄条，支持鼠标悬停浮出与点击按钮展开抽屉', async () => {
    setWindowSize(880, 875);
    renderRail();

    const aside = screen.getByRole('complementary');
    expect(aside).toHaveAttribute('data-rail-mode', 'slim');
    expect(await screen.findByRole('link', { name: '实验室主机（已开机）' })).toBeInTheDocument();

    // 鼠标移入触发半透明浮出
    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    expect(aside).toHaveAttribute('data-rail-mode', 'floating');
    expect(screen.getByText('实验室主机')).toBeInTheDocument();

    // 鼠标移出收起回窄条
    fireEvent.pointerLeave(aside, { pointerType: 'mouse' });
    expect(aside).toHaveAttribute('data-rail-mode', 'slim');

    // 点击按钮展开，按 Esc 收起
    fireEvent.click(screen.getByRole('button', { name: '展开侧栏' }));
    expect(aside).toHaveAttribute('data-rail-mode', 'floating');
    fireEvent.keyDown(aside, { key: 'Escape' });
    expect(aside).toHaveAttribute('data-rail-mode', 'slim');
  });

  it('手机与折叠屏外屏渲染顶部栏，点击菜单按钮打开并关闭侧滑抽屉', async () => {
    setWindowSize(375, 812);
    renderRail();

    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    const menuBtn = screen.getByRole('button', { name: '打开导航菜单' });
    fireEvent.click(menuBtn);

    const drawer = await screen.findByRole('complementary');
    expect(drawer).toHaveAttribute('data-rail-mode', 'mobile-drawer');
    expect(await screen.findByText('操作记录')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '关闭导航菜单' }));
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();

    // 窗口动态放大到宽屏时自动切换为常驻侧栏
    act(() => {
      setWindowSize(1440, 900);
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.getByRole('complementary')).toHaveAttribute('data-rail-mode', 'docked');
  });
});
