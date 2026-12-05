import { useState } from 'react';
import {
  Button,
  CopyText,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  Icon,
  KVList,
  Menu,
  PageHead,
  Pager,
  Panel,
  Segmented,
  SegTabs,
  Skeleton,
  StatusBadge,
  Switch,
  Table,
  useToast,
} from '../../ui';
import type { IconName, MenuItem, TableColumn } from '../../ui';
import styles from './DevUiPage.module.css';

const ALL_ICONS: IconName[] = [
  'monitor',
  'terminal',
  'power',
  'plus',
  'chevron-down',
  'chevron-right',
  'chevron-left',
  'user',
  'lock',
  'list',
  'sliders',
  'keyboard',
  'clipboard',
  'camera',
  'disc',
  'fullscreen',
  'logout',
  'check',
  'warn',
  'more',
  'refresh',
  'copy',
  'download',
];

interface SampleRow {
  id: string;
  time: string;
  name: string;
  status: 'ok' | 'fail';
}

const SAMPLE_ROWS: SampleRow[] = [
  { id: '1', time: '00-00 00:00', name: '第一条表格示例', status: 'ok' },
  { id: '2', time: '00-00 00:01', name: '第二条表格示例', status: 'fail' },
];

/** 开发模式专用组件清单页（/dev/ui），展示全部通用组件与浅色/深色状态 */
export function DevUiPage() {
  const toast = useToast();
  const [segVal, setSegVal] = useState<'a' | 'b' | 'c'>('a');
  const [swOff, setSwOff] = useState(false);
  const [swOn, setSwOn] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dangerDialogOpen, setDangerDialogOpen] = useState(false);
  const [page, setPage] = useState(1);

  const menuItems: MenuItem[] = [
    { key: 'restart', label: '重启', hint: '复位，不通知系统', onSelect: () => toast.show({ message: '选择了重启' }) },
    { key: 'soft-off', label: '正常关机', hint: '让系统自己关', onSelect: () => toast.show({ message: '选择了正常关机' }) },
    { key: 'hard-off', label: '强制断电', hint: '等于长按电源键', danger: true, onSelect: () => toast.show({ message: '选择了强制断电', tone: 'error' }) },
    { key: 'disabled', label: '休眠', disabled: true, disabledReason: '当前不可用', onSelect: () => undefined },
    { type: 'separator', key: 'sep' },
    { key: 'bios', label: '重启并进入 BIOS 设置', active: true, onSelect: () => toast.show({ message: '选择了进入 BIOS' }) },
  ];

  const columns: TableColumn<SampleRow>[] = [
    {
      key: 'time',
      header: '时间',
      width: '130px',
      render: (r) => <span className={styles.mono}>{r.time}</span>,
    },
    {
      key: 'name',
      header: '内容',
      width: 'minmax(0, 1fr)',
      render: (r) => r.name,
    },
    {
      key: 'status',
      header: '结果',
      width: '110px',
      render: (r) =>
        r.status === 'ok' ? (
          <StatusBadge tone="idle">成功</StatusBadge>
        ) : (
          <StatusBadge tone="red">失败</StatusBadge>
        ),
    },
  ];

  return (
    <div className={styles.page}>
      <PageHead
        title="组件清单（开发模式）"
        description="核对设计令牌、浅色与深色状态、键盘焦点环与弹窗/菜单 Esc 关闭。"
        action={
          <Button variant="primary" icon="plus" onClick={() => setDialogOpen(true)}>
            打开弹窗
          </Button>
        }
      />

      <Panel title="Button（浅色底）">
        <div className={styles.row}>
          <Button variant="primary">主按钮</Button>
          <Button variant="primary" icon="monitor">带图标主按钮</Button>
          <Button variant="primary" loading>加载中</Button>
          <Button variant="primary" disabled>主按钮禁用</Button>
          <Button variant="secondary" icon="refresh">次要按钮</Button>
          <Button variant="secondary" rightIcon="chevron-down">带右箭头</Button>
          <Button variant="secondary" disabled>次要禁用</Button>
          <Button variant="danger">危险确认</Button>
          <Button variant="danger-quiet">删除设备</Button>
          <Button variant="ghost">幽灵按钮</Button>
          <Button variant="secondary" icon="more" iconOnly aria-label="更多操作" />
          <Button variant="secondary" to="/login">链接按钮</Button>
        </div>
      </Panel>

      <Panel title="Button & StatusBadge（深色条）">
        <div className={styles.darkStrip} data-surface="dark">
          <StatusBadge tone="accent" onDark>已连接</StatusBadge>
          <StatusBadge tone="idle" onDark>未连接</StatusBadge>
          <StatusBadge tone="orange" onDark>等待确认</StatusBadge>
          <StatusBadge tone="green" onDark>正常</StatusBadge>
          <StatusBadge tone="red" onDark>出错</StatusBadge>
          <Button variant="primary" onDark icon="power">开机</Button>
          <Button variant="secondary" onDark>仍然连接</Button>
          <Button variant="ghost" onDark icon="keyboard">Ctrl+Alt+Del</Button>
          <Button variant="ghost" onDark icon="disc" active>镜像已挂载 · 读了 3 次</Button>
          <Button variant="ghost" onDark disabled icon="camera">禁用按钮</Button>
          <Button variant="danger-quiet" onDark>断开</Button>
        </div>
      </Panel>

      <Panel title="StatusBadge（浅色底）">
        <div className={styles.row}>
          <StatusBadge tone="green">已开机</StatusBadge>
          <StatusBadge tone="accent">这一个</StatusBadge>
          <StatusBadge tone="orange">睡眠中</StatusBadge>
          <StatusBadge tone="red">连不上</StatusBadge>
          <StatusBadge tone="idle">已关机</StatusBadge>
        </div>
      </Panel>

      <Panel title="Icon（全部 23 个）">
        <div className={styles.iconGrid}>
          {ALL_ICONS.map((name) => (
            <div key={name} className={styles.iconItem}>
              <Icon name={name} />
              <span>{name}</span>
            </div>
          ))}
        </div>
      </Panel>

      <Panel title="SegTabs & Segmented">
        <div className={styles.row}>
          <SegTabs
            ariaLabel="示例分页标签"
            items={[
              { key: 'overview', label: '概览', to: '/dev/ui#overview', active: true },
              { key: 'desktop', label: '远程桌面', to: '/dev/ui#desktop', active: false },
              { key: 'terminal', label: '串口终端', to: '/dev/ui#terminal', active: false },
              { key: 'hardware', label: '硬件', to: '/dev/ui#hardware', active: false },
            ]}
          />
          <Segmented
            ariaLabel="示例分段选择"
            value={segVal}
            onChange={setSegVal}
            options={[
              { value: 'a', label: '选项一' },
              { value: 'b', label: '选项二' },
              { value: 'c', label: '选项三' },
            ]}
          />
        </div>
      </Panel>

      <Panel title="Field & Switch & CopyText">
        <div className={styles.formGrid}>
          <Field label="名称" placeholder="例如：办公室的工作站" hint="可输入设备名称" />
          <Field label="AMT 地址" mono defaultValue="192.0.2.1" error="地址不在允许范围里。" />
          <Field label="密码" type="password" placeholder="输入密码" />
          <Field label="端口" type="number" mono defaultValue="16992" />
          <Field as="select" label="画质" defaultValue="color64k">
            <option value="color64k">64k 色</option>
            <option value="color256">256 色</option>
            <option value="gray">灰度</option>
          </Field>
          <Field as="textarea" label="粘贴文字" placeholder="输入要发送的英文字符" />
        </div>
        <div className={styles.row}>
          <Switch label="关闭状态开关" checked={swOff} onChange={setSwOff} />
          <Switch label="开启状态开关" checked={swOn} onChange={setSwOn} />
          <Switch label="禁用开关" checked={true} disabled onChange={() => undefined} />
        </div>
        <CopyText text="JBSWY3DPEHPK3PXP" />
      </Panel>

      <Panel title="Menu & Dialog & Toast">
        <div className={styles.row}>
          <Menu
            label="电源"
            ariaLabel="电源"
            header="现在：已开机"
            width={320}
            align="left"
            triggerProps={{ icon: 'power', rightIcon: 'chevron-down' }}
            items={menuItems}
          />
          <Menu label="加载中菜单" loading align="left" items={[]} />
          <Button variant="secondary" onClick={() => setDialogOpen(true)}>
            一般弹窗
          </Button>
          <Button variant="danger-quiet" onClick={() => setDangerDialogOpen(true)}>
            危险弹窗
          </Button>
          <Button variant="secondary" onClick={() => toast.show({ message: '命令已发出，正在等状态变化。' })}>
            普通提示
          </Button>
          <Button variant="secondary" onClick={() => toast.show({ message: '已保存。', tone: 'success' })}>
            成功提示
          </Button>
          <Button
            variant="danger-quiet"
            onClick={() => toast.show({ message: '30 秒了，设备状态没有变。', tone: 'error' })}
          >
            出错提示
          </Button>
        </div>
      </Panel>

      <Panel title="KVList（两列）">
        <KVList
          columns={2}
          items={[
            { label: '名称', value: '示例设备' },
            { label: '备注', value: '—' },
            { label: 'AMT 地址', value: '192.0.2.1:16992', mono: true },
            { label: '到设备这一段', value: '未加密', tone: 'orange' },
          ]}
        />
      </Panel>

      <Table
        minWidth={520}
        columns={columns}
        rows={SAMPLE_ROWS}
        rowKey={(r) => r.id}
        onRowClick={(r) => toast.show({ message: `点了：${r.name}` })}
      />
      <Pager page={page} pageSize={15} total={40} onPageChange={setPage} />

      <div className={styles.twoCol}>
        <Panel title="EmptyState">
          <EmptyState
            message="还没有设备。"
            action={<Button variant="primary" icon="plus">添加设备</Button>}
          />
        </Panel>
        <Panel title="ErrorState">
          <ErrorState
            message="设备清单读不到。"
            onRetry={() => toast.show({ message: '正在重试' })}
          />
        </Panel>
      </div>

      <Panel title="Skeleton">
        <Skeleton lines={3} height={18} />
      </Panel>

      <Dialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        title="一般弹窗示例"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDialogOpen(false)}>取消</Button>
            <Button variant="primary" onClick={() => setDialogOpen(false)}>确定</Button>
          </>
        }
      >
        <p className={styles.dialogBody}>按 Esc 或点遮罩可关闭，关闭后焦点自动回到触发按钮。</p>
      </Dialog>

      <Dialog
        open={dangerDialogOpen}
        onClose={() => setDangerDialogOpen(false)}
        title="强制断电确认示例"
        maxWidth={440}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDangerDialogOpen(false)}>取消</Button>
            <Button variant="danger" onClick={() => setDangerDialogOpen(false)}>强制断电</Button>
          </>
        }
      >
        <p className={styles.dialogBody}>机器会立刻断电或重启，没保存的内容会丢。</p>
      </Dialog>
    </div>
  );
}
