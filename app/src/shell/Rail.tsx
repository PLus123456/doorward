import { useState } from 'react';
import { Link, useLocation, useMatch } from 'react-router-dom';
import { deviceStatus, roleLabel } from '../lib/words';
import { Button, Icon, Skeleton } from '../ui';
import { DeviceFormDialog } from './DeviceFormDialog';
import { sortDevicesByName, useDevices } from './devices';
import { useLogout, useSession } from './session';
import styles from './Rail.module.css';

/** 左侧深色导航侧栏：品牌、设备清单、全局导航与当前用户 */
export function Rail() {
  const location = useLocation();
  const deviceMatch = useMatch('/devices/:id/*');
  const activeDeviceId = deviceMatch?.params.id;

  const { data: session } = useSession();
  const logout = useLogout();
  const { data: devices, isPending, error, refetch } = useDevices();

  const [addOpen, setAddOpen] = useState(false);

  const isAdmin = session?.user.role === 'admin';
  const sortedDevices = devices ? sortDevicesByName(devices) : [];

  const isAuditActive = location.pathname.startsWith('/audit');
  const isUsersActive = location.pathname.startsWith('/users');
  const isSettingsActive = location.pathname.startsWith('/settings');

  return (
    <aside className={styles.rail} data-surface="dark">
      <div className={styles.brand}>
        <Icon name="lock" className={styles.brandIcon} />
        <span className={styles.brandTitle}>AMT 跳板机</span>
      </div>

      <nav aria-label="设备" className={styles.deviceNav}>
        <span className={styles.sectionLabel}>
          {devices ? `设备 · ${devices.length} 台` : '设备'}
        </span>

        {isPending ? (
          <div className={styles.skeletonList} aria-busy="true">
            <Skeleton height={60} radius="var(--r-control)" className={styles.railSkeleton} />
            <Skeleton height={60} radius="var(--r-control)" className={styles.railSkeleton} />
          </div>
        ) : error ? (
          <div className={styles.deviceError} role="alert">
            <p className={styles.deviceErrorText}>设备清单读不到</p>
            <Button variant="secondary" onDark onClick={() => void refetch()}>
              再试一次
            </Button>
          </div>
        ) : (
          sortedDevices.map((device) => {
            const meta = deviceStatus(device);
            const isActive = activeDeviceId === device.id;
            return (
              <Link
                key={device.id}
                to={`/devices/${encodeURIComponent(device.id)}/overview`}
                aria-current={isActive ? 'page' : undefined}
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

        {isAdmin && (
          <button
            type="button"
            className={styles.addBtn}
            onClick={() => setAddOpen(true)}
          >
            <Icon name="plus" />
            添加设备
          </button>
        )}
      </nav>

      <div className={styles.bottom}>
        <nav aria-label="跳板机" className={styles.bottomNav}>
          <Link
            to="/audit"
            aria-current={isAuditActive ? 'page' : undefined}
            className={[styles.navLink, isAuditActive ? styles.activeItem : '']
              .filter(Boolean)
              .join(' ')}
          >
            <Icon name="list" />
            操作记录
          </Link>

          {isAdmin && (
            <Link
              to="/users"
              aria-current={isUsersActive ? 'page' : undefined}
              className={[styles.navLink, isUsersActive ? styles.activeItem : '']
                .filter(Boolean)
                .join(' ')}
            >
              <Icon name="user" />
              用户
            </Link>
          )}

          <Link
            to="/settings/account"
            aria-current={isSettingsActive ? 'page' : undefined}
            className={[styles.navLink, isSettingsActive ? styles.activeItem : '']
              .filter(Boolean)
              .join(' ')}
          >
            <Icon name="sliders" />
            设置
          </Link>
        </nav>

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
            disabled={logout.isPending}
            onClick={() => logout.mutate()}
          >
            <Icon name="logout" />
          </button>
        </div>
      </div>

      {isAdmin && (
        <DeviceFormDialog open={addOpen} onClose={() => setAddOpen(false)} />
      )}
    </aside>
  );
}
