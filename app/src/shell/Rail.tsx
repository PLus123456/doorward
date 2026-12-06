import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Link, useLocation, useMatch } from 'react-router-dom';
import { deviceStatus, roleLabel } from '../lib/words';
import { Button, Icon, Skeleton } from '../ui';
import { DeviceFormDialog } from './DeviceFormDialog';
import { sortDevicesByName, useDevices } from './devices';
import { useLogout, useSession } from './session';
import { useViewportMode } from './useViewportMode';
import styles from './Rail.module.css';

/** 提取窄条模式下设备的短标识（如 "实验室主机" → "20"，"备用工作站" → "备"） */
function shortDeviceBadge(name: string): string {
  const cleaned = name.replace(/^[.\-_\s]+/, '').trim();
  if (!cleaned) return '#';
  const asciiPrefix = /^[A-Za-z0-9]{1,2}/.exec(cleaned);
  if (asciiPrefix) {
    return asciiPrefix[0].toUpperCase();
  }
  return Array.from(cleaned)[0] ?? '#';
}

/**
 * 动态响应式深色导航侧栏：
 * - wide（宽屏桌面）：默认常驻展开，可点击收起为 56px 窄条，悬停半透明浮出
 * - compact（近 1:1 窗口 / 三星折叠屏内屏 / 平板）：默认 56px 窄条，悬停半透明浮出、点击展开抽屉
 * - mobile（手机竖屏 / 折叠屏外屏）：52px 顶部栏 + 侧滑半透明抽屉
 */
export function Rail() {
  const mode = useViewportMode();
  const location = useLocation();
  const deviceMatch = useMatch('/devices/:id/*');
  const activeDeviceId = deviceMatch?.params.id;

  const { data: session } = useSession();
  const logout = useLogout();
  const { data: devices, isPending, error, refetch } = useDevices();

  // 宽屏模式下是否固定展开（默认固定）；compact / mobile 下通过 drawerOpen 控制点击展开
  const [pinnedWide, setPinnedWide] = useState(true);
  const [hovered, setHovered] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const mobileDrawerRef = useRef<HTMLElement>(null);

  // 切换路由或屏幕形态时自动收起浮层抽屉
  useEffect(() => {
    setDrawerOpen(false);
    setHovered(false);
  }, [mode, location.pathname]);

  // 手机抽屉打开时将焦点移入抽屉，确保键盘导航与 Esc 关闭立即可用
  useEffect(() => {
    if (mode === 'mobile' && drawerOpen) {
      mobileDrawerRef.current?.focus();
    }
  }, [mode, drawerOpen]);

  const isAdmin = session?.user.role === 'admin';
  const sortedDevices = devices ? sortDevicesByName(devices) : [];
  const activeDevice = activeDeviceId
    ? sortedDevices.find((d) => d.id === activeDeviceId) ?? null
    : null;

  const isAuditActive = location.pathname.startsWith('/audit');
  const isUsersActive = location.pathname.startsWith('/users');
  const isSettingsActive = location.pathname.startsWith('/settings');

  const isDocked = mode === 'wide' && pinnedWide;
  const isFloating =
    (mode === 'wide' && !pinnedWide && hovered) ||
    (mode === 'compact' && (drawerOpen || hovered));
  const isExpanded = mode === 'mobile' ? drawerOpen : isDocked || isFloating;
  const isSlim = mode !== 'mobile' && !isExpanded;

  const handlePointerEnter = (e: ReactPointerEvent<HTMLElement>) => {
    // 仅鼠标/触控笔悬停触发浮出，触摸屏（折叠屏/平板）点击按钮展开避免误触
    if (e.pointerType !== 'touch' && !isDocked && mode !== 'mobile') {
      setHovered(true);
    }
  };

  const handlePointerLeave = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType !== 'touch' && hovered) {
      setHovered(false);
    }
  };

  const handleToggleRail = () => {
    if (mode === 'wide') {
      setPinnedWide((prev) => {
        const next = !prev;
        setHovered(false);
        return next;
      });
      return;
    }
    if (mode === 'compact') {
      setDrawerOpen((prev) => !prev);
      setHovered(false);
    }
  };

  const handleAsideKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape' && (drawerOpen || hovered)) {
      e.preventDefault();
      e.stopPropagation();
      setDrawerOpen(false);
      setHovered(false);
    }
  };

  const handleOpenAddDevice = () => {
    setDrawerOpen(false);
    setHovered(false);
    setAddOpen(true);
  };

  const mobileBarTitle = activeDevice
    ? activeDevice.name
    : isAuditActive
      ? '操作记录'
      : isUsersActive
        ? '用户'
        : isSettingsActive
          ? '设置'
          : 'AMT 跳板机';

  const mobileStatusMeta = activeDevice ? deviceStatus(activeDevice) : null;

  const toggleLabel =
    mode === 'wide'
      ? pinnedWide
        ? '收起侧栏'
        : '固定侧栏'
      : drawerOpen
        ? '收起侧栏'
        : '展开侧栏';

  const railClasses = [
    styles.rail,
    isSlim ? styles.railSlim : '',
    isFloating ? styles.railFloating : '',
    mode === 'mobile' ? styles.railMobileDrawer : '',
  ]
    .filter(Boolean)
    .join(' ');

  const renderAsideContent = () => (
    <>
      <div className={styles.topRow}>
        <div className={styles.brand} title="AMT 跳板机">
          <Icon name="lock" className={styles.brandIcon} />
          {!isSlim && <span className={styles.brandTitle}>AMT 跳板机</span>}
        </div>

        {mode === 'mobile' ? (
          <button
            type="button"
            className={styles.toggleBtn}
            aria-label="关闭导航菜单"
            title="关闭导航菜单"
            onClick={() => setDrawerOpen(false)}
          >
            <Icon name="close" />
          </button>
        ) : (
          <button
            type="button"
            className={[
              styles.toggleBtn,
              mode === 'wide' && !pinnedWide && isFloating ? styles.toggleBtnActive : '',
            ]
              .filter(Boolean)
              .join(' ')}
            aria-label={toggleLabel}
            title={toggleLabel}
            aria-expanded={isExpanded}
            onClick={handleToggleRail}
          >
            <Icon name={mode === 'compact' && drawerOpen ? 'close' : 'sidebar'} />
          </button>
        )}
      </div>

      <nav aria-label="设备" className={styles.deviceNav}>
        {!isSlim && (
          <span className={styles.sectionLabel}>
            {devices ? `设备 · ${devices.length} 台` : '设备'}
          </span>
        )}

        {isPending ? (
          <div className={styles.skeletonList} aria-busy="true">
            <Skeleton
              height={isSlim ? 40 : 54}
              width={isSlim ? 40 : undefined}
              radius="var(--r-control)"
              className={styles.railSkeleton}
            />
            <Skeleton
              height={isSlim ? 40 : 54}
              width={isSlim ? 40 : undefined}
              radius="var(--r-control)"
              className={styles.railSkeleton}
            />
          </div>
        ) : error && !devices ? (
          isSlim ? (
            <button
              type="button"
              className={styles.slimErrorBtn}
              aria-label="无法获取设备列表，点击重试"
              title="无法获取设备列表，点击重试"
              onClick={() => void refetch()}
            >
              <Icon name="warn" />
            </button>
          ) : (
            <div className={styles.deviceError} role="alert">
              <p className={styles.deviceErrorText}>无法获取设备列表</p>
              <Button variant="secondary" onDark onClick={() => void refetch()}>
                重试
              </Button>
            </div>
          )
        ) : (
          sortedDevices.map((device) => {
            const meta = deviceStatus(device);
            const isActive = activeDeviceId === device.id;
            const to = `/devices/${encodeURIComponent(device.id)}/overview`;

            if (isSlim) {
              return (
                <Link
                  key={device.id}
                  to={to}
                  aria-label={`${device.name}（${meta.label}）`}
                  title={`${device.name} · ${meta.label}（${device.host}）`}
                  aria-current={isActive ? 'page' : undefined}
                  className={[styles.slimDeviceItem, isActive ? styles.activeItem : '']
                    .filter(Boolean)
                    .join(' ')}
                >
                  <span>{shortDeviceBadge(device.name)}</span>
                  <span
                    className={styles.slimDot}
                    style={{ background: meta.railDotVar }}
                    aria-hidden="true"
                  />
                </Link>
              );
            }

            return (
              <Link
                key={device.id}
                to={to}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => {
                  setDrawerOpen(false);
                  setHovered(false);
                }}
                className={[styles.deviceItem, isActive ? styles.activeItem : '']
                  .filter(Boolean)
                  .join(' ')}
              >
                <span
                  className={styles.dot}
                  style={{ background: meta.railDotVar }}
                  aria-hidden="true"
                />
                <span className={styles.deviceMeta}>
                  <span className={styles.deviceName}>{device.name}</span>
                  <span className={styles.deviceHost}>{device.host}</span>
                </span>
                <span className={styles.deviceStatus} style={{ color: meta.railTextVar }}>
                  {meta.label}
                </span>
              </Link>
            );
          })
        )}

        {isAdmin &&
          (isSlim ? (
            <button
              type="button"
              className={styles.slimAddBtn}
              aria-label="添加设备"
              title="添加设备"
              onClick={handleOpenAddDevice}
            >
              <Icon name="plus" />
            </button>
          ) : (
            <button
              type="button"
              className={styles.addBtn}
              onClick={handleOpenAddDevice}
            >
              <Icon name="plus" />
              添加设备
            </button>
          ))}
      </nav>

      <div className={styles.bottom}>
        <nav aria-label="跳板机" className={styles.bottomNav}>
          <Link
            to="/audit"
            aria-label={isSlim ? '操作记录' : undefined}
            title={isSlim ? '操作记录' : undefined}
            aria-current={isAuditActive ? 'page' : undefined}
            onClick={() => {
              setDrawerOpen(false);
              setHovered(false);
            }}
            className={[
              isSlim ? styles.slimNavLink : styles.navLink,
              isAuditActive ? styles.activeItem : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <Icon name="list" />
            {!isSlim && '操作记录'}
          </Link>

          {isAdmin && (
            <Link
              to="/users"
              aria-label={isSlim ? '用户' : undefined}
              title={isSlim ? '用户' : undefined}
              aria-current={isUsersActive ? 'page' : undefined}
              onClick={() => {
                setDrawerOpen(false);
                setHovered(false);
              }}
              className={[
                isSlim ? styles.slimNavLink : styles.navLink,
                isUsersActive ? styles.activeItem : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              <Icon name="user" />
              {!isSlim && '用户'}
            </Link>
          )}

          <Link
            to="/settings/account"
            aria-label={isSlim ? '设置' : undefined}
            title={isSlim ? '设置' : undefined}
            aria-current={isSettingsActive ? 'page' : undefined}
            onClick={() => {
              setDrawerOpen(false);
              setHovered(false);
            }}
            className={[
              isSlim ? styles.slimNavLink : styles.navLink,
              isSettingsActive ? styles.activeItem : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <Icon name="sliders" />
            {!isSlim && '设置'}
          </Link>
        </nav>

        {isSlim ? (
          <button
            type="button"
            className={styles.logoutBtn}
            aria-label="退出登录"
            title={
              session
                ? `退出登录（${session.user.displayName} · ${roleLabel(session.user.role)}）`
                : '退出登录'
            }
            disabled={logout.isPending}
            onClick={() => logout.mutate()}
          >
            <Icon name="logout" />
          </button>
        ) : (
          <div className={styles.userRow}>
            {session && (
              <span className={styles.userLabel}>
                {`${session.user.displayName} · ${roleLabel(session.user.role)}`}
              </span>
            )}
            <button
              type="button"
              className={styles.logoutBtn}
              aria-label="退出登录"
              title="退出登录"
              disabled={logout.isPending}
              onClick={() => logout.mutate()}
            >
              <Icon name="logout" />
            </button>
          </div>
        )}
      </div>
    </>
  );

  return (
    <>
      {mode === 'mobile' ? (
        <>
          <header className={styles.mobileBar} data-surface="dark">
            <button
              type="button"
              className={styles.mobileMenuBtn}
              aria-label="打开导航菜单"
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen(true)}
            >
              <Icon name="menu" />
            </button>

            <div className={styles.mobileCenter}>
              {mobileStatusMeta ? (
                <span
                  className={styles.dot}
                  style={{ background: mobileStatusMeta.railDotVar }}
                  aria-hidden="true"
                />
              ) : (
                <Icon name="lock" className={styles.brandIcon} />
              )}
              <span className={styles.mobileTitle}>{mobileBarTitle}</span>
            </div>

            <span aria-hidden="true" />
          </header>

          {drawerOpen && (
            <>
              <div
                className={styles.backdrop}
                aria-hidden="true"
                onClick={() => setDrawerOpen(false)}
              />
              <aside
                ref={mobileDrawerRef}
                tabIndex={-1}
                className={railClasses}
                data-surface="dark"
                data-rail-mode="mobile-drawer"
                onKeyDown={handleAsideKeyDown}
              >
                {renderAsideContent()}
              </aside>
            </>
          )}
        </>
      ) : (
        <>
          <div
            className={[styles.spacer, !isDocked ? styles.spacerSlim : '']
              .filter(Boolean)
              .join(' ')}
            aria-hidden="true"
          />

          {mode === 'compact' && drawerOpen && (
            <div
              className={`${styles.backdrop} ${styles.backdropLight}`}
              aria-hidden="true"
              onClick={() => setDrawerOpen(false)}
            />
          )}

          <aside
            className={railClasses}
            data-surface="dark"
            data-rail-mode={isDocked ? 'docked' : isFloating ? 'floating' : 'slim'}
            onPointerEnter={handlePointerEnter}
            onPointerLeave={handlePointerLeave}
            onKeyDown={handleAsideKeyDown}
          >
            {renderAsideContent()}
          </aside>
        </>
      )}

      {isAdmin && (
        <DeviceFormDialog open={addOpen} onClose={() => setAddOpen(false)} />
      )}
    </>
  );
}
