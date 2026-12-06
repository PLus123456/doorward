/**
 * amt-console 接口契约（类型部分）· v1
 *
 * 这个文件是前后端共用的唯一类型来源：
 *   - 后端实现这里描述的 REST 接口和浏览器 SDK；
 *   - 前端只按这里的类型写界面，开发期用 mock 实现同一套类型。
 * 接口的路径、权限、错误码写在 docs/CONTRACT.md。
 *
 * 改接口时同时更新本文件和接口文档。
 * 只放类型，不放运行时代码。
 */

// ───────────────────────── 通用 ─────────────────────────

/** ISO 8601 UTC 时间，例如 "2026-12-05T12:00:18Z"。界面负责换成本地时间显示。 */
export type ISODate = string;

export type Role = 'admin' | 'operator' | 'viewer';

/** 所有非 2xx 响应的 body。error 是稳定的英文代号（见 docs/CONTRACT.md 错误码表），message 是给人看的中文。 */
export interface ApiError {
  error: string;
  message: string;
  /** 429 时：还要等多少秒 */
  retryAfterSec?: number;
  /** 422 时：哪个字段错了 → 中文原因 */
  fields?: Record<string, string>;
}

export interface Page<T> {
  items: T[];
  /** 从 1 开始 */
  page: number;
  pageSize: number;
  total: number;
}

// ───────────────────────── 登录与会话 ─────────────────────────

export interface Me {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  totpEnabled: boolean;
  /** 用的是临时密码：先改密码，其余接口一律 403 setup_required */
  mustChangePassword: boolean;
  /** 系统要求两步验证而这个账号还没开：先去开 */
  mustEnrollTotp: boolean;
}

export interface SessionInfo {
  user: Me;
  /** 所有非 GET 请求都要放进请求头 X-CSRF-Token */
  csrfToken: string;
  idleTimeoutSec: number;
  expiresAt: ISODate;
  server: {
    version: string;
    /** false = 现在是明文 HTTP，界面要常驻提示 */
    https: boolean;
  };
}

/** POST /api/auth/login 的结果：还要不要输验证码 */
export type LoginStep = { next: 'totp' } | { next: 'done' };

export interface LoginSession {
  id: string;
  createdAt: ISODate;
  lastSeenAt: ISODate;
  ip: string;
  userAgent: string;
  /** 就是发请求的这一个 */
  current: boolean;
}

export interface TotpSetup {
  /** otpauth://… 给验证器 App 扫 */
  otpauthUrl: string;
  /** 手动输入用的密钥（Base32） */
  secret: string;
  /** 二维码，SVG 源码，直接内嵌显示 */
  qrSvg: string;
}

// ───────────────────────── 设备 ─────────────────────────

export type PowerState = 'on' | 'off' | 'sleep' | 'hibernate' | 'unknown';

export type PowerAction =
  | 'on'
  | 'off-soft' //  正常关机（让系统自己关）
  | 'off-hard' //  强制断电
  | 'reset' //     重启（硬复位）
  | 'cycle' //     断电再开机
  | 'sleep'
  | 'hibernate'
  | 'on-bios' //   开机并进入 BIOS 设置
  | 'reset-bios' // 重启并进入 BIOS 设置
  | 'reset-pxe' //  重启并从网络启动
  | 'reset-ider-cd' //     重启并从挂载的光盘镜像启动
  | 'reset-ider-floppy'; // 重启并从挂载的软盘镜像启动

export type SessionKind = 'desktop' | 'terminal' | 'media' | 'advanced';

/** 一条正在进行的连接（经过跳板机转发的流） */
export interface ActiveSession {
  id: string;
  kind: SessionKind;
  /** 用户名 */
  user: string;
  deviceId: string;
  deviceName: string;
  since: ISODate;
  /** 来源地址。非管理员看别人的连接时是空串。 */
  ip: string;
}

export interface Device {
  id: string;
  name: string;
  /** 备注，可以是空串 */
  note: string;
  host: string;
  port: number;
  /** 跳板机到这台 AMT 之间是否用 TLS */
  tls: boolean;
  amtUser: string;
  /** 服务端有没有存密码。密码本身任何接口都不返回。 */
  hasPassword: boolean;
  /** 能否连上 AMT；null = 还没查过 */
  reachable: boolean | null;
  power: {
    state: PowerState;
    /** 这个状态是什么时候读到的；null = 从没读到过 */
    checkedAt: ISODate | null;
  };
  amtVersion: string | null;
  activeSessions: ActiveSession[];
  lastConnectedAt: ISODate | null;
  createdAt: ISODate;
}

export interface DeviceOverview {
  hostname: string | null;
  model: string | null;
  /** 管理员控制模式 / 客户端控制模式 */
  controlMode: 'admin' | 'client' | 'unknown';
  /** 连远程桌面前要不要对面的人同意 */
  consent: 'none' | 'kvm' | 'all' | 'unknown';
  /** AMT 上这三项功能开没开 */
  features: { desktop: boolean; terminal: boolean; media: boolean };
  network: {
    kind: 'wired' | 'wireless';
    mac: string;
    ip: string | null;
    dhcp: boolean | null;
    linkUp: boolean | null;
  }[];
  amtTime: ISODate | null;
}

export interface DeviceDetail extends Device {
  /** 按现在的电源状态和这台机器的能力，服务端允许当前用户做的电源动作。界面只显示这里列出的。 */
  availablePowerActions: PowerAction[];
  /** 读不到时为 null，原因在 overviewError */
  overview: DeviceOverview | null;
  overviewError: string | null;
}

export interface DeviceInput {
  name: string;
  note?: string;
  host: string;
  /** 默认 16992（tls 为 true 时 16993） */
  port?: number;
  tls?: boolean;
  amtUser: string;
  /** 只写不读。PATCH 时不传 = 不改 */
  amtPassword?: string;
}

export interface DeviceTestResult {
  ok: boolean;
  amtVersion?: string;
  /** 中文，一句话说明结果 */
  message: string;
}

/** 一组「名称：值」。名称由服务端给中文，界面原样显示。 */
export type KV = { label: string; value: string };

export interface Hardware {
  platform: KV[];
  bios: KV[];
  baseboard: KV[];
  /** 每个元素是一颗处理器 / 一条内存 / 一块盘 */
  processors: KV[][];
  memory: KV[][];
  storage: KV[][];
}

/** AMT 自己的事件日志 */
export interface AmtEvent {
  time: ISODate;
  severity: 'info' | 'warning' | 'critical';
  source: string;
  description: string;
}

/** AMT 自己的审计日志（不是跳板机的操作记录） */
export interface AmtAuditRecord {
  time: ISODate;
  initiator: string;
  event: string;
  detail: string;
  address: string | null;
}

// ───────────────────────── 操作记录（跳板机自己的审计） ─────────────────────────

export type AuditType =
  | 'login.ok'
  | 'login.fail'
  | 'login.locked'
  | 'logout'
  | 'session.start' // 远程桌面 / 串口终端 / 挂载镜像 / 高级控制台 开始
  | 'session.end'
  | 'power'
  | 'advanced.op' // 管理员在高级控制台里做的一个写操作（哪个对象、哪个方法在 details 里）
  | 'device.create'
  | 'device.update'
  | 'device.delete'
  | 'user.create'
  | 'user.update'
  | 'user.delete'
  | 'account.password'
  | 'account.totp'
  | 'settings.update'
  | 'denied'; // 被拒绝的请求（越权、不在白名单的地址、来源不对的 WebSocket……）

export interface AuditRecord {
  id: string;
  time: ISODate;
  /** 用户名；没登录时的事件为 null */
  user: string | null;
  ip: string;
  type: AuditType;
  deviceId: string | null;
  deviceName: string | null;
  /** 中文一句话，界面原样显示，例如「让 实验室主机 强制断电」 */
  summary: string;
  ok: boolean;
  details: Record<string, unknown>;
}

// ───────────────────────── 用户与设置（管理员） ─────────────────────────

export interface User {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  disabled: boolean;
  totpEnabled: boolean;
  lastLoginAt: ISODate | null;
  createdAt: ISODate;
}

export interface UserInput {
  username: string;
  displayName: string;
  role: Role;
}

/** 新建用户、重置密码时返回。临时密码只出现这一次。 */
export interface TempPassword {
  tempPassword: string;
}

export type DesktopQuality = 'color64k' | 'color256' | 'gray';

export interface Settings {
  idleTimeoutMin: number;
  maxSessionHours: number;
  maxLoginFailures: number;
  lockoutMin: number;
  requireTotp: boolean;
  /** 空串 = 不通知 */
  notifyWebhookUrl: string;
  defaultDesktopQuality: DesktopQuality;
}

export interface SystemInfo {
  version: string;
  startedAt: ISODate;
  /** 例如 "198.51.100.28:3010" */
  listen: string;
  https: boolean;
  /** 配置文件里允许连的设备地址，带端口，例如 "198.51.100.19:16992,16994"（只读，网页上改不了） */
  allowedTargets: string[];
  dataDir: string;
}

// ───────────────────────── 浏览器 SDK（sdk/） ─────────────────────────
// 远程桌面、串口终端、挂载镜像是「流」，走 WebSocket 转发。协议细节全部包在 SDK 里，
// 界面只调用下面这些函数，不直接碰 WebSocket，也不引用 web/ 里的旧模块。

export type LinkState =
  | 'connecting'
  | 'consent' // 仅远程桌面：对面屏幕上显示了 6 位数字，等用户输入
  | 'connected'
  | 'closed';

export interface CloseInfo {
  reason:
    | 'user' //        自己点的断开
    | 'busy' //        别人正在用
    | 'auth' //        AMT 账号密码不对
    | 'unreachable' // 连不上设备
    | 'disabled' //    AMT 上没开这个功能
    | 'denied' //      没权限 / 登录过期
    | 'kicked' //      被管理员断开
    | 'timeout'
    | 'error';
  /** 中文，界面原样显示 */
  message: string;
}

export interface LinkStats {
  connectedMs: number;
  bytesIn: number;
  bytesOut: number;
}

export type Unsubscribe = () => void;

/**
 * 按键组合：小写，用 + 连接。修饰键 ctrl / alt / shift / win，
 * 键名 esc tab enter del backspace up down left right f1…f12 printscreen 以及单个字符。
 * 例：'f10'  'alt+tab'  'ctrl+alt+f1'
 */
export type KeyCombo = string;

export interface DesktopSession {
  readonly state: LinkState;
  /** 现在实际在用的画质和只看模式。界面上的选中状态读这两个值，不要自己记。 */
  readonly quality: DesktopQuality;
  readonly viewOnly: boolean;
  /** 订阅后立刻回调一次当前状态；变成 'closed' 时带 CloseInfo */
  onState(cb: (state: LinkState, info?: CloseInfo) => void): Unsubscribe;
  /** 约每秒一次 */
  onStats(cb: (s: LinkStats & { width: number; height: number }) => void): Unsubscribe;
  submitConsentCode(code: string): void;
  cancelConsent(): void;
  sendCtrlAltDel(): void;
  sendKeys(combo: KeyCombo): void;
  /** 「粘贴文字」：把文字当作键盘输入敲过去 */
  typeText(text: string): void;
  setQuality(q: DesktopQuality): void;
  setViewOnly(viewOnly: boolean): void;
  /** 当前画面，PNG */
  screenshot(): Promise<Blob>;
  close(): void;
}

export interface TerminalSession {
  /** 不会出现 'consent' */
  readonly state: LinkState;
  onState(cb: (state: LinkState, info?: CloseInfo) => void): Unsubscribe;
  onStats(cb: (s: LinkStats) => void): Unsubscribe;
  sendKeys(combo: KeyCombo): void;
  typeText(text: string): void;
  focus(): void;
  close(): void;
}

export interface MediaSession {
  /** 不会出现 'consent' */
  readonly state: LinkState;
  onState(cb: (state: LinkState, info?: CloseInfo) => void): Unsubscribe;
  /** reads = 对面读了多少次镜像 */
  onStats(cb: (s: LinkStats & { reads: number }) => void): Unsubscribe;
  close(): void;
}

export interface AmtSdk {
  /**
   * 远程桌面。键盘鼠标的捕获由 SDK 挂在 canvas 上：
   * 界面要给 canvas 设 tabIndex=0，不要自己监听全局键盘事件。
   */
  openDesktop(opts: {
    deviceId: string;
    canvas: HTMLCanvasElement;
    quality?: DesktopQuality;
    viewOnly?: boolean;
  }): DesktopSession;

  /** 串口终端。SDK 把终端画进 container，界面只负责给它一块地方。 */
  openTerminal(opts: { deviceId: string; container: HTMLElement }): TerminalSession;

  /** 挂载镜像（IDE-R）。文件留在浏览器里，对面读到哪块传哪块。两个至少给一个。 */
  mountMedia(opts: { deviceId: string; cdrom?: File; floppy?: File }): MediaSession;
}
