import { Outlet, useMatch } from 'react-router-dom';
import { HttpWarning } from './HttpWarning';
import { Rail } from './Rail';
import styles from './AppShell.module.css';

/** 登录后的主布局外壳：左侧深色侧栏，右侧浅色工作区 */
export function AppShell() {
  const isDesktopRoute = Boolean(useMatch('/devices/:id/desktop'));

  return (
    <div className={styles.shell}>
      <Rail />
      <main
        className={[styles.main, isDesktopRoute ? styles.mainDesktop : '']
          .filter(Boolean)
          .join(' ')}
      >
        <HttpWarning />
        <Outlet />
      </main>
    </div>
  );
}
