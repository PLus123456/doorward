import { Button, Panel } from '../ui';

export interface PlaceholderPageProps {
  title: string;
  showHomeLink?: boolean;
}

/** 占位页面（供尚未实现的全局页与 404 页面使用） */
export function PlaceholderPage({ title, showHomeLink = false }: PlaceholderPageProps) {
  return (
    <Panel>
      <h1 style={{ margin: 0, fontSize: 'var(--fs-h1)', fontWeight: 700 }}>{title}</h1>
      {showHomeLink && (
        <div>
          <Button variant="secondary" to="/devices">
            返回设备页
          </Button>
        </div>
      )}
    </Panel>
  );
}
