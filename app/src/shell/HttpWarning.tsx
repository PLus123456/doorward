import { useSession } from './session';
import styles from './HttpWarning.module.css';

/** 明文 HTTP 常驻提示条（不可关闭） */
export function HttpWarning() {
  const { data: session } = useSession();

  if (!session || session.server.https !== false) {
    return null;
  }

  return (
    <p data-amt-http-warning="" className={styles.banner} role="status">
      当前为明文 HTTP，登录密码与远程画面未加密
    </p>
  );
}
