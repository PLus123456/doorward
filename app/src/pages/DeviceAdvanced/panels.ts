export interface AdvancedPanelItem {
  panel: number;
  name: string;
  description: string;
}

export interface AdvancedPanelGroup {
  title: string;
  items: ReadonlyArray<AdvancedPanelItem>;
}

/** 高级入口页 3 组共 11 项原版配置面板定义 */
export const ADVANCED_PANEL_GROUPS: ReadonlyArray<AdvancedPanelGroup> = [
  {
    title: '网络',
    items: [
      { panel: 8, name: '网络设置', description: '有线、无线网卡的地址' },
      { panel: 17, name: '互联网设置', description: '远程访问（CIRA）和环境检测' },
    ],
  },
  {
    title: '安全',
    items: [
      { panel: 16, name: '安全设置', description: '证书和 TLS' },
      { panel: 11, name: 'AMT 用户账户', description: 'AMT 自己的账号和权限' },
      { panel: 18, name: '系统防护', description: 'System Defense 的过滤规则' },
      { panel: 19, name: '代理在线监视', description: 'Agent Presence 看门狗' },
    ],
  },
  {
    title: '工具',
    items: [
      { panel: 22, name: '事件订阅', description: '把 AMT 事件发到别处' },
      { panel: 23, name: '定时唤醒', description: '让机器按时开机' },
      { panel: 21, name: '第三方数据存储', description: '存在 AMT 里的小块数据' },
      { panel: 20, name: '脚本编辑器', description: '原版的脚本工具' },
      { panel: 12, name: 'WS-Man 浏览器', description: '直接查看 AMT 的对象' },
    ],
  },
];

/** 按 panel 号精确查找对应高级配置项 */
export function findAdvancedPanel(
  panelParam: string | undefined,
): AdvancedPanelItem | undefined {
  if (!panelParam) {
    return undefined;
  }
  for (const group of ADVANCED_PANEL_GROUPS) {
    for (const item of group.items) {
      if (String(item.panel) === panelParam) {
        return item;
      }
    }
  }
  return undefined;
}
