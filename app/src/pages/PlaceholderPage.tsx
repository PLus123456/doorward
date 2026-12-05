import { Button } from '../ui';

export interface PlaceholderPageProps {
  title: string;
  showHomeLink?: boolean;
}

/** 占位页面（供 F1 路由骨架使用，后续任务替换为正式页面） */
export function PlaceholderPage({ title, showHomeLink = false }: PlaceholderPageProps) {
  return (
    <main style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <h1 style={{ margin: 0, fontSize: 'var(--fs-h1)', fontWeight: 700 }}>{title}</h1>
      {showHomeLink && (
        <div>
          <Button variant="secondary" to="/devices">
            回到设备
          </Button>
        </div>
      )}
    </main>
  );
}
