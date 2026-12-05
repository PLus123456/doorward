import { useSession } from './session';
import styles from './HttpWarning.module.css';

/** 明文 HTTP 常驻提示条（不可关闭） */
export function HttpWarning() {
  const { data: session } = useSession();

  if (!session || session.server.https !== false) {
    return null;
  }

  return (
    <p className={styles.banner} role="status">
      现在是明文 HTTP：登录密码和远程画面在局域网里没有加密。
    </p>
  );
}
