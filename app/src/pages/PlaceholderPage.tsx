import { Button } from '../ui';
import { useLogout, useSession } from '../shell/session';

export interface PlaceholderPageProps {
  title: string;
  showHomeLink?: boolean;
}

/** 占位页面（供尚未实现的路由过渡使用） */
export function PlaceholderPage({ title, showHomeLink = false }: PlaceholderPageProps) {
  const { data: session } = useSession();
  const logout = useLogout();

  return (
    <main style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <h1 style={{ margin: 0, fontSize: 'var(--fs-h1)', fontWeight: 700 }}>{title}</h1>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
        {showHomeLink && (
          <Button variant="secondary" to="/devices">
            回到设备
          </Button>
        )}
        {session && !showHomeLink && (
          <Button
            variant="secondary"
            loading={logout.isPending}
            onClick={() => logout.mutate()}
          >
            退出
          </Button>
        )}
      </div>
    </main>
  );
}
