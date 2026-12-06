# 界面规格

本页写 Doorward（自托管的 Intel® AMT 网页跳板机）网页界面的约定：原则、技术栈、组件、各个页面、用词和 mock，给改 `app/` 的贡献者看。接口见[接口契约](api.md)，类型在 [`contract/contract.ts`](../../contract/contract.ts)。界面上的具体文案以 `app/src` 里的代码为准，本页引用的是写这份文档时代码里的句子。

## 0. 原则：界面不许撒谎

1. **选中、开关、状态的样子必须由数据驱动。** 不把某个选项的「选中」样式写死在标记里。
2. **读不到就说读不到。** 不显示默认值、占位值或上一次的值而不加说明。旧数据要标明是多久以前读到的。
3. **做完操作，重新读一次，按读到的结果说话。** 例如点了关机：状态变了才说变了，30 秒没变就说还是原来的状态。不能点完就显示「成功」。
4. **示意数据不进成品。** mock 只在开发模式存在，正式构建里不能有任何假数据、假时间、假用户名。
5. **界面上的每个数字、时间、名字都来自接口。** 截图和示意图里的数字只是示意。

## 1. 技术栈和目录

- Vite + React 19 + TypeScript（`strict: true`），Node 20 及以上。
- 路由用 `react-router-dom` 7（`createBrowserRouter`），取数用 `@tanstack/react-query` 5。
- 样式：普通 CSS + CSS Modules（`*.module.css`）。颜色、字体、圆角、阴影等变量在 `src/styles/tokens.css`；动效变量（缓动曲线、时长，减弱动效时缩到 0.01 毫秒）在 `src/styles/base.css`。
- 测试：Vitest + `@testing-library/react`，jsdom 环境，配置在 `vite.config.ts`。

依赖就是下面这些，新增依赖需要先讨论：

- `dependencies`：`react`、`react-dom`、`react-router-dom`、`@tanstack/react-query`。
- `devDependencies`：`vite`、`@vitejs/plugin-react`、`typescript`、`vitest`、`jsdom`、`@testing-library/react`、`@testing-library/dom`、`@testing-library/user-event`、`@testing-library/jest-dom`、`@types/react`、`@types/react-dom`、`@types/node`。
- 不用 Tailwind、组件库（MUI、Ant Design、shadcn、Radix、Headless UI……）、图标包、CSS-in-JS、动画库、状态管理库、日期库、axios、ESLint。

其他约定：

- 字体用系统字体（`tokens.css` 里的 `--font-ui`、`--font-mono`），不加载任何字体文件。
- 页面不引用任何外部地址（字体、脚本、图片、统计）：跳板机要在断网时也能用，CSP 也不允许。
- 不写内联 `<script>`；构建产物文件名带哈希。
- `app/public/favicon.svg` 是品牌图标（拱门里一个 `>_` 提示符），颜色直接写在文件里（取自侧栏那组变量），`index.html` 引用它。没有它的话，浏览器每次打开页面都会去要 `/favicon.ico`，后端多一个 404。
- 不往 `localStorage` / `sessionStorage` 放任何和登录、密码有关的东西。唯一的一项是 `amt.lastDevice`（上次打开的设备 id），读写集中在 `src/lib/lastDevice.ts`；别的文件里不出现 `localStorage`，`sessionStorage` 一律不用。
- 不给 `window`、`document` 加键盘监听（远程桌面要用键盘）。弹窗、菜单的 Esc 在它们自己的元素上用 `onKeyDown` 处理。

目录：

```
app/
  index.html  package.json  tsconfig.json  vite.config.ts
  legacy-theme.css        原版界面（高级控制台）的换肤样式，构建原版界面时读取
  public/favicon.svg
  src/
    main.tsx              入口。VITE_MOCK 为 '1' 时用动态 import 换成 mock
    router.tsx            路由表（第 4 节）
    styles/tokens.css     设计变量
    styles/base.css       reset、body、焦点环、动效变量
    api/client.ts         fetch 封装：带 X-CSRF-Token，把非 2xx 变成抛出的错误，处理 401 和 setup_required
    api/index.ts          Api 接口和真实实现
    api/sessionChannel.ts 多个标签页之间同步登录状态
    api/mock/             mock 实现和假数据
    sdk/index.ts          取得 AmtSdk：真实的从仓库的 sdk/ 引入，mock 的在 sdk/mock.ts
    ui/                   通用组件，一个组件一个文件夹（第 2 节）
    shell/                外壳：侧栏、设备页头、会话边界、再验证弹窗、电源控制、设备表单等
    pages/                一个路由一个文件夹
    lib/format.ts         时间、时长、字节的显示（第 7 节）
    lib/power.ts          电源动作的文案表（第 6.2 节）
    lib/words.ts          状态、角色、连接类型等的中文（第 5.3、第 8 节）
    lib/lastDevice.ts     读写 amt.lastDevice（全站唯一用 localStorage 的地方）
    test/setup.ts         测试初始化
```

类型一律从 `contract/contract.ts` 引入，不在 `app/` 里重新定义：

- `tsconfig.json` 里写 `"paths": { "@contract": ["../contract/contract.ts"] }`，`"include"` 里加上 `"../contract"`，并打开 `"verbatimModuleSyntax": true`。
- 代码里一律写 `import type { Device } from '@contract'`。它是纯类型文件，运行时不存在，所以只能用 `import type`，也不用在 `vite.config.ts` 里配别名。

`Api` 接口：接口契约表格里的每一行对应一个函数，名字固定如下，真实实现和 mock 实现都实现这个接口。取数的函数另外接受 `{ signal }`，用来取消请求。

```
login  submitTotp  logout  getSession  touchSession  reauth
changePassword  setupTotp  enableTotp  disableTotp  listMySessions  revokeMySession
listDevices  getDevice  createDevice  updateDevice  deleteDevice  testDevice  sendPower
getHardware  listAmtEvents  listAmtAudit
listAudit  auditExportUrl  listActiveSessions  killActiveSession
listUsers  createUser  updateUser  resetUserPassword  resetUserTotp  deleteUser
getSettings  updateSettings  testWebhook  getSystem
```

开发服务器：`VITE_MOCK=1 npm run dev` 用 mock。不带这个变量时，开发服务器（监听 `127.0.0.1`）把 `/api`、`/legacy` 和 WebSocket 转发到 `http://127.0.0.1:3010`，并把 `Origin` 改写成后端的地址（后端严格校验来源）。后端可以用 `node tools/demo.mjs` 起一个连着假 AMT 的（见[部署](deployment.md)）。

## 2. 组件（`src/ui/`）

页面只用这些组件拼。每个组件都要支持键盘操作和可见的焦点环。可点的东西高度不低于 `--h-control`（44px）；侧栏窄条里的设备方块是 40px，是例外。颜色一律用 `tokens.css` 的变量，组件里不写死色值。

| 组件 | 说明 |
|---|---|
| `Button` | `variant`：`primary`（`--accent` 底、白字）、`secondary`（`--panel` 底、`--line-2` 边）、`danger`（`--red` 底、白字，只用在确认弹窗里）、`danger-quiet`（`--red-wash` 底、`--red` 字）、`ghost`（无底无边）。`onDark`：放在深色条上的配色（例如 `danger-quiet` 是 `--rail-red-wash` 底）。高 44，圆角 10（深色条上 9）。可带左右图标（`icon`、`rightIcon`），`loading` 时禁用并显示转圈，另有 `active`、`fullWidth`、`iconOnly`。传 `to` 渲染成路由链接，传 `href`（可加 `download`）渲染成普通链接 |
| `Icon` | 所有图标集中在 `ui/Icon/Icon.tsx`：`monitor terminal power plus chevron-down chevron-right chevron-left user lock gate list sliders keyboard clipboard camera disc fullscreen logout check warn more refresh copy download sidebar menu close` |
| `StatusBadge` | 圆点 + 文字的药丸。`tone`：`green` `accent` `orange` `red` `idle`，分别用对应的 wash 底色；`onDark` 用在深色条上 |
| `Panel` | 面板：`--panel` 底、`--line` 边、圆角 12、内边距 20（`noPadding` 去掉内边距）。可带标题行（左标题，右操作） |
| `PageHead` | 全局页面的页头：标题 + 一句说明（`--fg-3`）+ 右侧可选操作 |
| `SegTabs` | 分段标签：`--well` 底的槽里一排项，当前项 `--panel` 底带 `--shadow-tab`，有滑动的指示块。项是链接，带 `aria-current="page"`。设备的六个栏目、页内子标签都用它 |
| `Segmented` | 样子和 `SegTabs` 一样，但项是按钮，用来在两到六个值里选一个；选中项由 `value` 决定 |
| `Field` | 标签 + 输入框（高 44、圆角 10、`--line-2` 边）+ 说明 + 错误。支持 `text` `password` `number` `url` 和 `<select>`、`<textarea>` |
| `Switch` | 开关，状态来自 `checked` |
| `Menu` | 点按钮弹出的菜单（`--panel` 底、圆角 12、`--shadow-pop`）。项可以有右侧小字、危险样式、禁用加原因，当前项打勾。方向键、Home、End 移动；Esc、Tab、点外面关闭。键盘事件在菜单自己的元素上处理 |
| `Dialog` | 模态弹窗：`--overlay` 遮罩、`--panel` 底、圆角 14、标题、正文、底部按钮。焦点圈在里面，Esc 关闭（在弹窗自己的元素上处理），关闭后焦点回到触发它的按钮。`closeOnOverlayClick`、`closeOnEscape` 可以关掉这两种关闭方式 |
| `Toast` | 右上角提示，最多同时 3 条，多了挤掉最早的。普通的 5 秒消失，出错的要手动关；每条都有「关闭」按钮 |
| `Table` | 表头小字 `--fg-3`，行之间细线，窄屏时在自己的盒子里横向滚动 |
| `Pager` | 「上一页」「第 N 页，共 M 页」「下一页」 |
| `KVList` | 「名称：值」列表，可以排成两列。值可以标成等宽，也可以带颜色（`tone`） |
| `EmptyState` | 一句话 + 可选的第二行（`detail`）+ 可选按钮 |
| `ErrorState` | 出错原因（服务端的 `message`）+「重试」 |
| `Skeleton` | 加载时的灰块，形状接近将要出现的内容 |
| `CopyText` | 等宽文字 + 复制按钮，复制后按钮上显示「已复制」2 秒 |

开发模式下有一个 `/dev/ui` 页面，把所有组件的各种状态摆出来；正式构建里没有。

## 3. 外壳和导航

整个界面是左右两块：左边一条深色侧栏，右边浅色工作区。全站只有这一条侧栏；设备的六个栏目是工作区顶上的一排分段标签。**任何页面都不出现第二条竖着的菜单。**

**侧栏 `Rail`**（`--rail` 底，登录后的所有页面都有）按窗口大小有三种形态（`shell/useViewportMode.ts`）：

| 形态 | 条件 | 样子 |
|---|---|---|
| 宽屏 | 宽 ≥ 1160px 且宽高比 ≥ 1.28 | 侧栏常驻，宽 252px。可以收起成 56px 的窄条（不记住）；收起后鼠标悬停时浮出 260px 的半透明面板，不挤占工作区 |
| 紧凑 | 其余情况（近似方形的窗口、分屏、平板） | 默认是 56px 的窄条，悬停浮出 260px 的面板；点切换按钮展开成浮层，点遮罩、按 Esc 或换页时收起 |
| 手机 | 宽 ≤ 640px | 顶部一条 52px 的深色栏：左边「打开导航菜单」按钮，中间是当前设备名（带状态圆点）、页面名或「Doorward」。侧栏从左边滑出成抽屉（宽 min(296px, 84vw)），焦点移进抽屉，Esc 关闭 |

侧栏展开时，从上到下：

1. 品牌：`gate` 图标 +「Doorward」。
2. 小字「设备 · N 台」，N 是 `listDevices` 返回的数量（还没取到时只写「设备」）。
3. 设备清单：每台一行（最小高 54px、圆角 10），按名字排序，每 10 秒重新取一次，标签页不可见时暂停。一行里：状态圆点、名字（粗）、名字下面等宽小字 `host`、右侧状态文字。圆点颜色和文字按 5.3 的表。当前打开的那台是 `--rail-active` 底。点一行 → `/devices/:id/overview`。加载时是两行骨架；读不到又没有旧数据时，显示「无法获取设备列表」和「重试」。
4. 虚线框按钮「添加设备」（只有管理员看得到），打开 6.1 的弹窗。
5. 一条细线，然后三个带图标的链接：操作记录、用户（只有管理员看得到）、设置（→ `/settings/account`）。当前页那一项是 `--rail-active` 底。
6. 最下面一行：`<显示名> · <角色中文>`，右边一个 `logout` 图标按钮（`aria-label="退出登录"`）。

窄条形态：每台设备是一个 40px 的方块，显示名字开头的一两个字母或数字（大写），没有就显示第一个字，角上一个状态圆点，悬停提示「<名字> · <状态>（<host>）」；「添加设备」是虚线加号按钮；导航和退出只显示图标；清单读不到时显示一个红色的警告按钮（「无法获取设备列表，点击重试」）。

侧栏固定在窗口左边、占满窗口高度，不跟着工作区滚动。侧栏自己的内容放不下时，设备清单那一段在侧栏内部滚动，底部的链接和用户那一行始终看得见。

**设备页头 `DeviceHead`**（`/devices/:id/…` 的所有页，在工作区最上面）：

- 第一行：设备名 + 电源状态 `StatusBadge` + 等宽小字「<型号> · AMT <版本>」（只有一样就只写那一样，都没有就不显示）。右边是「电源」按钮和菜单（操作员和管理员才有，见 6.2）。
- 第二行：`SegTabs`：概览、远程桌面、串口终端、硬件、日志、高级。只读角色看不到「远程桌面」「串口终端」；只有管理员看得到「高级」。这一行的右侧留给页面放一行等宽小字（远程桌面、串口终端用它显示连接信息）。

**全局页头 `PageHead`**：操作记录、用户、设置这三页用它。

**明文提示条 `HttpWarning`**：`SessionInfo.server.https` 为 false 时，工作区最上方常驻一条提示（`--orange-wash` 底、`--orange` 字、圆角 10）：「当前为明文 HTTP，登录密码与远程画面未加密」。不能关掉。服务端在返回的 HTML 里也插了一条同样意思的提示，前端渲染出自己的提示条后它会隐藏。

**没有主题切换。** 只有这一套配色。颜色都走变量，以后要加全黑主题只需要再加一组变量，所以组件里不写死色值。

**长度**：每个页面控制在一到两屏。超过大约 10 项的内容要分页或分子标签，不做成一长条。

## 4. 路由

| 路径 | 页面 | 谁能进 |
|---|---|---|
| `/` | 跳到 `/devices` | |
| `/login` | 登录（没有侧栏） | 没登录的人。已登录的跳到 `/setup`（需要首次设置时）、`from` 或 `/devices` |
| `/setup` | 首次设置：改密码、开两步验证（没有侧栏） | `mustChangePassword` 或 `mustEnrollTotp` 为 true 的人。没登录的跳到 `/login` |
| `/devices` | 不是一个页面：跳到某台设备的概览，规则见 5.3 | 登录 |
| `/devices/:id` | 跳到 `/devices/:id/overview` | 登录 |
| `/devices/:id/overview` | 概览 | 登录 |
| `/devices/:id/desktop` | 远程桌面 | 操作员+ |
| `/devices/:id/terminal` | 串口终端 | 操作员+ |
| `/devices/:id/hardware` | 硬件，`?tab=platform\|bios\|baseboard\|cpu\|memory\|storage` | 登录 |
| `/devices/:id/logs` | 日志，`?tab=events\|amt-audit&page=N` | 登录 |
| `/devices/:id/advanced` | 高级（入口页） | 管理员 |
| `/devices/:id/advanced/:panel` | 高级里的某一项（嵌原版界面） | 管理员 |
| `/audit` | 操作记录，筛选条件放在查询参数里 | 登录 |
| `/users` | 用户 | 管理员 |
| `/settings` | 跳到 `/settings/account` | 登录 |
| `/settings/account` | 我的账户 | 登录 |
| `/settings/security` | 安全 | 管理员 |
| `/settings/system` | 系统 | 管理员 |
| `/dev/ui` | 组件陈列，只在开发模式有 | |
| 其他 | 「页面不存在」+「返回设备页」（没有侧栏，没登录也能看到） | |

- 没登录访问任何页 → `/login?from=<原路径>`，登录后回去（`from` 会先校验）。
- 会话中途过期（任何接口返回 401）→ `/login?expired=1&from=…`。
- 任何接口返回 403 `setup_required` → `/setup`。
- 角色不够 → 工作区里显示「当前账号无权访问此页面」，不跳转。
- 设备 id 不存在 → 工作区里显示「找不到这台设备」。
- 高级里的面板号不存在 → 「找不到该高级设置项」+「返回高级」。

## 5. 各页面

### 5.1 登录 `/login`

- 居中一张卡片，标题「登录」，上方步骤条「1 密码 — 2 验证码」，当前步由状态决定。
- 第一步：用户名、密码、按钮「下一步」。提交后：`{next:'done'}` 直接进；`{next:'totp'}` 到第二步。
- 第二步：输入框「6 位验证码」（占位「输入验证器里的 6 位数字」，`inputMode="numeric"`、`autoComplete="one-time-code"`、最多 6 位，输满自动提交）和按钮「登录」；文字按钮「改用恢复码」换成「恢复码」输入框，再点「改用验证码」换回来；还有「返回」。
- 出错时在表单下方显示：`bad_credentials` →「用户名或密码错误」；`bad_code` →「验证码错误」；`locked` →「输错次数过多，<倒计时>后再试」；`rate_limited` 和其他 429 → 服务端的 `message` 加「<倒计时>后再试」。倒计时按 `retryAfterSec`（没有就按 60 秒），写成「N 秒」「M 分钟」或「M 分 S 秒」，期间按钮禁用。其他接口错误显示服务端的 `message`；连不上服务器显示「无法连接服务器，请稍后重试」。
- 从 `?expired=1` 进来时，上方显示「登录已过期，请重新登录」。
- 表单下面那行说明固定写「每次登录（无论成败）都会记录」。不写具体的次数和分钟数：那些是可配的，登录前拿不到。
- 登录成功后：需要首次设置的去 `/setup`，否则去 `from` 或 `/devices`。

### 5.2 首次设置 `/setup`

版式和登录页一样（居中一张卡片），顶部有品牌和一个「退出」按钮。按需要显示一步或两步，两步都要时显示步骤条「1 改密码 — 2 两步验证」。做完进 `/devices`。

- 改密码（`mustChangePassword`）：标题「修改临时密码」；「当前密码」（就是临时密码）、「新密码」（说明「至少 10 位，不能与用户名相同」）、「确认新密码」；两次不一致显示「两次输入的新密码不一致」；按钮「修改密码」。服务端报错时显示它的 `message`。
- 开两步验证（`mustEnrollTotp`）：标题「开启两步验证」。调 `setupTotp`，显示二维码（`qrSvg` 直接内嵌）、可复制的密钥和「重新生成二维码」；输入 6 位验证码（输满自动提交）→ `enableTotp`。
- 成功后把恢复码列出来（等宽，「复制全部」一键复制），提示「恢复码仅显示这一次，离开本页后无法再查看」，要勾选「我已妥善保存恢复码」才能点「完成」。显示恢复码的地方（这里，以及 5.12 的弹窗）不能用 Esc 或点遮罩关掉，只能勾选之后点「完成」。

### 5.3 设备清单（侧栏）和「没有设备」

没有单独的设备列表页，设备清单就是侧栏里那几行（第 3 节）。

状态的文字和颜色，侧栏、设备页头、概览都用这一张表（在 `lib/words.ts`）：

| 条件（从上往下，先中先用） | 文字 | 徽标 `tone` | 侧栏圆点 |
|---|---|---|---|
| `reachable === false` | 连不上 | `red` | `--rail-red` |
| `reachable === null` | 未检测 | `idle` | `--rail-idle` |
| `power.state === 'on'` | 已开机 | `green` | `--rail-green` |
| `'off'` | 已关机 | `idle` | `--rail-idle` |
| `'sleep'` | 睡眠中 | `orange` | `--rail-orange` |
| `'hibernate'` | 已休眠 | `idle` | `--rail-idle` |
| `'unknown'` | 状态未知 | `idle` | `--rail-idle` |

侧栏一行右侧的状态文字：已开机用 `--rail-green`，连不上用 `--rail-red`，睡眠中用 `--rail-orange`，其余用 `--rail-fg-2`。

- `/devices`：有设备时，跳到 `amt.lastDevice` 记的那台（它还在清单里的话）的概览，否则跳到按名字排第一的那台。每次进入某台设备的任意页面，把它的 id 写进 `amt.lastDevice`。
- 一台都没有：工作区显示「暂无设备」。管理员带「添加设备」按钮，其他人显示「请联系管理员添加设备」。
- 清单读不到：显示整块的 `ErrorState`。

### 5.4 设备概览 `/devices/:id/overview`

所有设备页都每 5 秒重新取一次设备（`getDevice`）。概览一屏放完，三块面板：

1. **运行状态**（上排左）：圆点 + 大字电源状态（文字按 5.3 的表）+ 等宽小字「<多久以前>更新」（从没读到过写「尚未检测」）。下面一行：有人在用时「<用户> 正在用<连接类型>，已连 <时长>」（多于一条时后面加「等 N 条」），没人用时「当前无人使用」。再下面是按钮（操作员+才有）：机器开着或状态未知时，主按钮「远程桌面」、次要按钮「串口终端」；关机、睡眠、休眠时，主按钮「开机」（走 6.2 的确认），「远程桌面」是次要按钮；连不上时没有按钮。「开机」只在 `availablePowerActions` 里有 `on` 时才显示（5.5、5.6 里机器关着时的「开机」同理），没有的话只留「远程桌面」。面板右下角等宽小字「上次连接 <时间>」或「尚未连接过」。
2. **最近操作**（上排右）：这台设备最近 5 条操作记录（时间 + `summary`），每 5 秒刷新；右上「全部记录」→ `/audit?deviceId=…`。没有就写「暂无操作记录」。
3. **设备信息**（下排通栏，`KVList` 排两列）：名称；备注；AMT 地址（`host:port`，等宽）；AMT 版本；设备连接加密（`tls` 为 true 写「已加密」，否则 `--orange` 色的「未加密」）；型号；主机名；控制模式（`admin` 管理员控制模式、`client` 客户端控制模式、`unknown` 未知）；远程桌面需现场确认（`none` 不需要、`kvm` 需要、`all` 需要（含串口与镜像）、`unknown` 未知）；功能（远程桌面、串口终端、镜像各自开没开）；每块网卡一行（名称「网卡」或「网卡 N」，内容是有线或无线、MAC、IP（没有写「无 IP」）、DHCP 或固定、已连接或未连接，后两项读不到就不写）。
   - `overview` 为 null 时：前面的基本信息照常显示，后面换成一行 `overviewError`（为空时写「未能获取设备详细信息」）和「重新获取」按钮（调 `getDevice(id, {fresh:true})`）。

管理员在「设备信息」面板的标题行右侧有三个按钮：「编辑设备」「测试连接」（调 `testDevice`，把 `message` 用 Toast 显示）「删除设备」（`danger-quiet`）。删除弹窗的标题是「删除设备：<名字>」，正文「删除后将清除该设备的连接配置与已存 AMT 密码，且无法恢复。请输入设备名称确认。」，输入设备名才能确认；删除后提示「设备已删除」，清掉 `amt.lastDevice`，回到 `/devices`。

### 5.5 远程桌面 `/devices/:id/desktop`

设备页头下面是一整块：上面是画面区（`--screen` 底），下面紧贴一条深色工具条（`--rail` 底），两者合起来圆角 12。

**连接过程**（状态来自 `DesktopSession.onState`，不另记一套）：

| 情况 | 画面区显示 |
|---|---|
| 进页面时设备是关机、睡眠、休眠 | 「设备当前<状态>，暂无画面」+「开机」（走 6.2）和「仍然连接」 |
| 进页面时设备开着或状态未知 | 直接调 `sdk.openDesktop` |
| 机器开机了，还没有连接 | 自动连接 |
| `connecting` | 转圈 +「正在连接…」+「取消」 |
| `consent` | 「请输入对方屏幕上显示的 6 位确认码」+ 输入框（占位「6 位确认码」）+「确定」「取消」 |
| `connected` | 显示 canvas |
| `closed`，原因 `user` | 「已断开连接」+「重新连接」 |
| `closed`，其他原因 | 显示 `CloseInfo.message`（为空时「连接已断开」）+「重新连接」 |

画面区里的提示是深色底上的浅色字（`--rail-fg`、`--rail-fg-2`），按钮用 `onDark` 的样子。

- canvas：`tabIndex={0}`，宽度撑满画面区，高度按 `onStats` 给的宽高比（没拿到之前按 16:9），等比缩小并居中。画面区加工具条这一整块不超出窗口剩下的高度，页面不出现纵向滚动条；有明文提示条时也一样，按实际剩余高度算，不写死一个数。手机形态下画面按宽高比排，页面可以滚动。
- 不给 `window` / `document` 加键盘监听。
- 离开页面（切路由、关标签）时调 `close()`。同一个标签页同时只开一条远程桌面。

**工具条**（没连上时，除状态药丸外全部禁用）：

| 按钮 | 做什么 |
|---|---|
| 状态药丸 | `connected` 时是 `--rail-accent-wash` 底的「已连接」；「等待确认」用 `--rail-orange`；「连接中」「未连接」用 `--rail-fg-2` |
| Ctrl+Alt+Del | `sendCtrlAltDel()` |
| 特殊按键（菜单） | Esc、F2、F9、F10、F12、Del、Win、Alt+Tab、Alt+F4、Ctrl+Alt+F1、Ctrl+Alt+F2、Ctrl+Alt+F7 → `sendKeys('esc')` 等 |
| 粘贴文字 | 弹窗：多行输入框「发送内容」，说明「将模拟键盘逐字输入，仅支持英文与符号」，按钮「发送」→ `typeText(text)` |
| 截图 | `screenshot()`，下载成 `<设备名>-<YYYYMMDD-HHmmss>.png`；失败时提示「截图保存失败」 |
| 挂载镜像 | 见下 |
| 画质（菜单） | 64k 色、256 色、灰度 → `setQuality`。按钮上写「画质：<当前值>」，当前值读 `session.quality`，菜单里当前项打勾 |
| 全屏（靠右） | 画面区和工具条这一整块进全屏（Fullscreen API）。全屏时工具条隐藏，鼠标移到离屏幕底边 64px 以内时出现 3 秒 |
| 断开（靠右） | `close()`，用 `danger-quiet` 的深色条样子 |

**挂载镜像**：弹窗里两个文件选择「光盘镜像（.iso）」「软盘镜像（.img）」，至少选一个，按钮「挂载」→ `sdk.mountMedia`。弹窗里写明「镜像保存在本机，按需分段传输（速度较慢）；离开本页将自动卸载。」挂载后，工具条上的「挂载镜像」变成 `--rail-accent-wash` 底的「镜像已挂载 · 已读 N 次」（N 来自 `onStats`），点它弹出菜单「卸载」。镜像是单独的一条连接：远程桌面断开了，只要镜像还挂着，「卸载」就要能点。离开页面时关掉这条连接。挂载失败提示「挂载镜像失败」，镜像连接断开提示「镜像连接已断开」。

**连接信息**（等宽小字，来自 `onStats`）显示在设备页头第二行的右侧：「已连 HH:MM:SS · 宽 × 高 · 收 <字节>」，字节单位按大小在 KB、MB、GB 之间换。没连上时不显示。

### 5.6 串口终端 `/devices/:id/terminal`

结构和 5.5 相同，区别：

- 画面区是一个 `<div>`（`--screen` 底、内边距 16、最小高度 480px），交给 `sdk.openTerminal({deviceId, container})`。里面的东西由 SDK 画，前端不管。
- 机器关着时显示「设备当前<状态>，暂无输出」+「开机」「仍然连接」。
- 没有 `consent` 状态。
- 工具条：状态药丸、Ctrl+C（`sendKeys('ctrl+c')`）、特殊按键（Esc、F2、F9、F10、F12、Del）、粘贴文字、断开。
- 点画面区时调 `session.focus()`。
- 连接信息：「已连 HH:MM:SS · 收 <字节> · 发 <字节>」。

### 5.7 硬件 `/devices/:id/hardware`

设备页头下面一排 `SegTabs`：平台、BIOS、主板、处理器、内存、存储，对应 `?tab=`，右侧「刷新」按钮。只取一次 `getHardware`。

- 平台、BIOS、主板：一块面板，一个 `KVList`。
- 处理器、内存、存储：每个元素一块面板，标题「处理器 N」「内存 N」「存储 N」，排不下就换行。
- 没有数据时写「暂无硬件信息」。
- 标签和值都原样显示服务端给的文字。

### 5.8 日志 `/devices/:id/logs`

设备页头下面一排 `SegTabs`：事件日志、AMT 审计日志（`?tab=`），右侧「刷新」。每页 15 条，用 `Pager`，页码放在 `?page=`。

- 事件日志的列：时间（等宽）、级别（`info` 写「一般」用 `idle`，`warning` 写「警告」用 `orange`，`critical` 写「严重」用 `red`）、来源、内容。
- AMT 审计日志的列：时间、操作者、事件、详情、来源地址。
- 表格上方一行小字，说明这是 AMT 固件自己记的日志，跳板机上谁做了什么要看左侧的「操作记录」。
- 没有记录时写「暂无日志」。

### 5.9 高级 `/devices/:id/advanced`（管理员）

入口页：一条 `--orange-wash` 底的提示「以下为原版管理界面，直接修改 AMT 底层配置；误改可能导致无法连接该设备。」下面三组磁贴，每组一个小标题，每个磁贴是一个链接（名字 + 一句说明 + 右侧箭头）：

| 组 | 名字 | 说明 | `:panel` |
|---|---|---|---|
| 网络 | 网络设置 | 有线与无线网卡配置 | 8 |
| 网络 | 互联网设置 | 远程访问（CIRA）与环境检测 | 17 |
| 安全 | 安全设置 | 证书与 TLS 加密 | 16 |
| 安全 | AMT 用户账户 | AMT 内置账号与权限 | 11 |
| 安全 | 系统防护 | System Defense 网络过滤规则 | 18 |
| 安全 | 代理在线监视 | Agent Presence 状态监视 | 19 |
| 工具 | 事件订阅 | AMT 事件转发订阅 | 22 |
| 工具 | 定时唤醒 | 按计划定时开机 | 23 |
| 工具 | 第三方数据存储 | AMT 固件数据存储 | 21 |
| 工具 | 脚本编辑器 | 原版脚本执行工具 | 20 |
| 工具 | WS-Man 浏览器 | 直接浏览与调试 AMT 对象 | 12 |

子页 `/devices/:id/advanced/:panel`：设备页头照常（「高级」是当前栏目）；下面一行是返回「高级」的链接和这一项的名字；再下面一个 `<iframe>` 占满剩余高度（最小 480px，`--line` 边、圆角 12），`src="/legacy/?device=<id>&panel=<N>&embed=1"`，`title` 写这一项的名字。iframe 里面的东西不归前端管（原版页面的换肤样式在 `app/legacy-theme.css`）。mock 模式下 iframe 换成一块占位面板，写「原版界面（联调后才有）」。

### 5.10 操作记录 `/audit`

`PageHead`：标题「操作记录」，说明「记录所有操作行为，仅追加不可篡改」；管理员右侧有「导出 CSV」（带当前筛选参数的下载链接）。

- 第一块面板「正在进行的连接」：`listActiveSessions` 的结果，每 10 秒取一次。每行：谁、哪台设备、连接类型、「已连 <时长> · <来源地址>」、「断开」按钮（管理员对所有行都有，其他人只对自己的有）。点「断开」不再确认，成功提示「已断开连接」。空时写「当前无活动连接」。
- 筛选一行，都反映在查询参数里，每项都有「全部」：用户（只有管理员有，选项来自 `listUsers`）→ `user`；设备（来自 `listDevices`）→ `deviceId`；类型（登录、连接、电源、设备变更、用户与设置、被拒绝，对应关系见下）→ `type`；时间（今天、7 天、30 天）→ `range=today|7d|30d|all`，换算成从本地零点算起的 `since`；页码 → `page`。
- 表格每页 15 条：时间（等宽）、操作者（没有就写「—」）、操作内容（`summary`）、设备、来源地址（等宽）、结果（`ok` 为 true 是 `idle` 的「成功」，false 是 `red` 的「失败」）。没有记录写「暂无操作记录」。
- 点一行弹出「操作详情」：把 `details` 用 `KVList` 列出来（值是对象的，用等宽显示 JSON）；没有详情写「无更多详情」。

类型选项对应的 `type` 参数：

| 选项 | `type` |
|---|---|
| 登录 | `login.ok,login.fail,login.locked,logout` |
| 连接 | `session.start,session.end` |
| 电源 | `power` |
| 设备变更 | `device.create,device.update,device.delete,advanced.op` |
| 用户与设置 | `user.create,user.update,user.delete,account.password,account.totp,settings.update` |
| 被拒绝 | `denied` |

### 5.11 用户 `/users`（管理员）

`PageHead`：标题「用户」，说明「管理可登录本跳板机的账号与权限」，右侧「添加用户」。

表格：用户名、显示名、角色、两步验证（绿色「已开启」/ 橙色「未开启」）、上次登录（没有写「从未登录」）、状态（正常 / 已停用）、操作（`more` 图标的菜单）。表格下面一行：「权限说明：管理员拥有全部权限；操作员可使用远程桌面、串口与电源；只读仅可查看状态与日志。」没有用户时写「暂无用户」。

- 添加用户弹窗：用户名（说明「3–32 位小写字母或数字」）、显示名、角色（三个单选，默认只读，各带一句说明：管理员「拥有全部管理权限」，操作员「可使用远程桌面、串口与电源」，只读「仅可查看状态与日志」）。成功后弹出「临时密码」弹窗（`CopyText`），写明「临时密码仅显示这一次，对方首次登录后必须修改。」，按钮「我记好了」；点遮罩不会关掉它。
- 行菜单：
  - 改角色：弹窗里选，按「保存」，成功提示「已保存」。
  - 停用 / 启用：直接生效，提示「已停用」/「已启用」。
  - 重置密码：先确认（「重置后将生成新的临时密码，对方下次登录后必须修改。」），结果同上，显示一次临时密码。
  - 重置两步验证：先确认（「重置后将关闭该用户的两步验证；若系统强制开启，对方下次登录需重新绑定。」）。
  - 分隔线后是删除：弹窗写「删除后该账号将无法登录，且不可恢复。请输入用户名确认。」，输入用户名后点「删除用户」。
- `last_admin`、`self_forbidden` 这类错误，把服务端的 `message` 用 Toast 显示。

### 5.12 设置 `/settings/…`

`PageHead`：标题「设置」。下面一排 `SegTabs`：我的账户、安全、系统（后两个只有管理员看得到）。

**我的账户**（三块面板）：

1. 修改密码：当前密码、新密码、确认新密码、按钮「修改密码」。成功后提示「密码已修改，其他设备上的登录均已退出」。
2. 两步验证：说明「登录时除密码外，还需输入验证器 6 位验证码」，徽标显示已开启 / 未开启。没开 →「开启」，流程同 5.2（弹窗里也有「重新生成二维码」，恢复码的提示是「恢复码仅显示这一次，关闭后无法再次查看」）；开着 →「关闭」（弹窗里输「当前密码」和「验证码」；`totp_required` 时显示服务端的 `message`；成功提示「已关闭两步验证」）。
3. 已登录设备：`listMySessions`，每行：来源地址、浏览器（`userAgent` 原样，截到 60 个字）、上次活动时间；当前这个会话显示「当前设备」标记，其他会话有「退出」按钮（调 `revokeMySession`，不再确认）。面板标题右侧一行等宽小字，来自 `SessionInfo`：「N 分钟无操作自动退出 · 本次登录将于 <时间> 到期」。没有时写「暂无已登录设备」。

**安全**：一个表单 +「保存」。字段：

- 闲置自动退出（分钟）
- 单次登录最长有效（小时）
- 连续输错锁定次数
- 锁定时长（分钟）
- 全员强制两步验证（`Switch`）
- 远程桌面默认画质（选择）
- 告警通知（Webhook）（`Switch`）+「发送测试」（调 `testWebhook`，显示 `message`）。说明固定写「接收地址由服务器配置文件管理。目前只会发测试通知，还没有事件会触发告警。」开关变了才提交 `notifyWebhookUrl`（`'configured'` 或空串）。

保存后用返回的 `Settings` 重新填表，提示「已保存」；哪个字段返回的值和提交的不一样，就在那个字段下面写「保存后已调整为 X」。数字不合法时写「请输入有效数字」。

**系统**：面板「系统信息」，只读的 `KVList`：版本、启动时间、监听地址、HTTPS（是 / 否）、允许连接的设备地址（每个一行，等宽）、数据目录。下面一句：「允许连接的设备白名单在服务器配置文件中管理，网页端仅支持查看。」

## 6. 弹窗

### 6.1 添加 / 编辑设备（管理员）

字段：名称（必填，占位「例如：办公室工作站」）；备注（选填）；AMT 地址（必填，IP，说明「仅支持配置白名单内的地址」）；端口（默认 16992；打开 TLS 时，端口为空或还是默认值，就跟着变成 16993）；「使用 TLS 加密连接」（`Switch`）；AMT 用户名（默认填 `admin`）；AMT 密码（说明「将加密保存在服务端，后续不再明文显示」）。

- 添加时密码必填。编辑时密码框是空的，占位文字「留空则不修改」；**任何时候都不回显已存的密码**。
- 密码框 `type="password"`、`autoComplete="new-password"`。
- 前端先查必填项和端口范围（「请填写设备名称」「请填写 AMT 地址」「端口需为 1–65535 的整数」「请填写 AMT 密码」）。提交出错：`host_not_allowed` 显示在地址字段下面；`validation` 按 `fields` 显示到各字段。
- 按钮：添加时是「添加」，编辑时是「保存」（成功提示「已保存」）。
- 添加成功后先跳到新设备的概览，再自动调一次 `testDevice`，把 `message` 用 Toast 显示（按成功或出错用不同样式）。

### 6.2 电源菜单和确认

菜单只列 `availablePowerActions` 里有的动作，按下面的顺序，文案在 `lib/power.ts`：

| `action` | 菜单文字 | 右侧小字 | 确认方式 |
|---|---|---|---|
| `on` | 开机 | | 一般 |
| `reset` | 重启 | 强制复位，不经过系统 | 危险 |
| `off-soft` | 正常关机 | 通知系统安全关机 | 一般 |
| `off-hard` | 强制断电 | 直接断电，等同长按电源键 | 危险 |
| `cycle` | 断电再开机 | | 危险 |
| `sleep` | 睡眠 | | 一般 |
| `hibernate` | 休眠 | | 一般 |
| （分隔线） | | | |
| `on-bios` | 开机并进入 BIOS | | 一般 |
| `reset-bios` | 重启并进入 BIOS | | 危险 |
| `reset-pxe` | 重启并从网络启动 | | 危险 |
| `reset-ider-cd` | 重启并从光盘启动 | | 危险 |
| `reset-ider-floppy` | 重启并从软盘启动 | | 危险 |

- 菜单最上面一行小字「当前状态：<电源状态>」。取到了但是空的，显示一条禁用的「当前无可用电源操作」。
- 「强制断电」这一项用危险样式（`--red` 字）。
- 确认弹窗标题「<菜单文字>：<设备名>」。`activeSessions` 不空时，每条连接加一行「<用户> 正在用<连接类型>。」
- 一般确认：按钮「取消」「确定」。
- 危险确认：正文「设备会立即断电或重启，未保存的数据将会丢失。」，要勾选「我了解风险，确认执行」才能点 `danger` 的确认按钮（按钮上的字就是菜单文字）。
- 确认后调 `sendPower`，然后：
  1. Toast「指令已发送，等待状态更新…」。
  2. 每 2 秒取一次设备（`getDevice(id)`，不带 `fresh`：后端在电源命令之后自己会加快读取），最多 30 秒。这 30 秒里页面切到后台、换到别的页面也照常取。对同一台设备发新命令会取消上一次的跟踪，退出登录取消全部。
  3. 电源状态或能不能连上变了 → Toast「<设备名> 已变为<状态>」。
  4. 30 秒没变 → 出错样式的 Toast「已等待 30 秒，<设备名> 仍为<状态>」。
  5. 接口直接报错 → 出错样式的 Toast，显示服务端的 `message`（没有时写「无法发送电源指令，请稍后重试」）。

## 7. 通用规则

- **三种状态都要做**：每个取数的地方都要有加载中（`Skeleton`）、空、出错（`ErrorState`）三种样子。
- **已经显示出来的内容，不因为一次刷新失败就换成出错页。** 设备页定时刷新失败、但之前读到过数据时：页面照旧显示之前的内容（子页面不卸载，远程桌面、串口终端的连接不能因此断开），在页头下面加一条 `--orange-wash` 底的提示「设备刷新失败，当前显示 <多久以前>的数据」和「重试」。只有一次都没读到过，才显示整块的 `ErrorState`。
- **会话过期**：任何接口返回 401 `unauthenticated`，跳到 `/login?expired=1&from=…`，登录页上方显示「登录已过期，请重新登录」。
- **会话边界**（`shell/SessionBoundary.tsx`）：每次登录用一份新的查询缓存；多个标签页之间通过 `BroadcastChannel` 同步登录和退出；页面重新可见时再核对一次会话，核对期间盖一层「正在核对登录状态…」。
- **上报「有人在操作」**：后端算闲置时不认页面自己定时发的请求（见[接口契约](api.md)第 2 节），所以前端要告诉它有人在用。`shell/ActivityTracker.tsx` 包在应用最外层，在自己的元素上（捕获阶段）听 `pointerdown`、`wheel`、`keydown`，不挂在 `window` / `document` 上。有过动作就记一下；每分钟检查一次，这一分钟里有过动作就调一次 `touchSession`，没有就不调。页面不可见时、没登录时不调。
- **再验证一次**：任何接口返回 403 `reauth_required`，弹出全站共用的弹窗「请重新验证身份」（`shell/ReauthDialog.tsx`），里面是「密码」和「6 位验证码」两个输入框，按钮「取消」「验证」。验证调 `reauth`；成功后自动把刚才那个请求重发一遍，用户不用重做；同时有几个请求在等时共用这一个弹窗。失败时显示「密码错误」「验证码错误」「输错次数过多，<倒计时>后再试」或「无法连接服务器，请重试」。取消就放弃刚才的操作。
- **时间**：接口给的是 UTC，显示成浏览器本地时间。今天的写「今天 HH:mm」；今年的写「MM-DD HH:mm」；更早的写「YYYY-MM-DD HH:mm」。鼠标悬停显示完整时间（`YYYY-MM-DD HH:mm:ss`）。时间不合法写「—」。
- **多久以前**：60 秒内「N 秒前」，60 分钟内「N 分钟前」，再久就写时间。
- **时长**：正在计时的写 `HH:MM:SS`；描述性的写「N 分钟」「N 小时」「N 小时 M 分钟」。
- **字节**：按 1024 进位，写 `KB` `MB` `GB`，保留一位小数；不到 1 MiB 也写成 KB。
- **等宽字体**：地址、端口、版本号、时间、MAC、密钥、临时密码。
- **按钮文字是动词**，写要发生的事（「开机」「断开」「保存」），不写「确认」「提交」「OK」。
- **出错的话**：说清发生了什么、接下来能做什么。不写「操作失败」「未知错误」这种话，优先显示服务端给的 `message`。
- **颜色只表示状态**：绿 = 开着、正常；强调色（青绿）= 主按钮、链接、连接进行中；橙 = 要留意；红 = 故障或危险操作。不拿来做装饰，不用渐变，不用彩色左边条。

## 8. 用词表（全站统一）

| 用这个 | 不用 | 指什么 |
|---|---|---|
| 远程桌面 | KVM、远程控制 | 看对面的屏幕、动键盘鼠标 |
| 串口终端 | SOL、Serial-over-LAN | |
| 挂载镜像 | IDE-R、IDER、虚拟光驱 | |
| 电源 | 电源控制 | |
| 正常关机 / 强制断电 | 软关机 / 硬关机 | |
| 设备 | 计算机、主机、节点 | 一台带 AMT 的机器 |
| 操作记录 | 审计、审计日志 | 跳板机自己记的：谁做了什么 |
| AMT 审计日志、事件日志 | | AMT 固件自己记的 |
| 两步验证 | 2FA、双因素、MFA | |
| 验证码 | OTP、动态口令 | 验证器 App 里的六位数字 |
| 恢复码 | 备用码 | |
| 管理员 / 操作员 / 只读 | admin / operator / viewer | 角色 |
| 高级 | 经典模式、旧版 | 原版界面那部分 |
| 连不上 | 离线、不可达 | |
| 退出 | 登出、注销 | |

连接类型的中文：`desktop` 远程桌面、`terminal` 串口终端、`media` 镜像、`advanced` 高级控制台。

`AMT`、`BIOS`、`TLS`、`HTTPS`、`MAC`、`IP`、`DHCP`、`WS-Man`、`CIRA` 保留英文。中文和英文、数字之间加一个空格。

## 9. mock

- `VITE_MOCK=1` 时，`api/mock/` 和 `sdk/mock.ts` 顶替真实实现，所有页面不连后端也能点通。只认 `'1'` 这一个值；`VITE_MOCK=0`、空串、不设，都是不开 mock。
- 假数据：四台设备（一台开着；一台关着；一台连不上，`overview` 为 null；一台的状态是十分钟前读到的，而且不响应电源命令，用来看 30 秒没变的提示）、三个用户（三种角色各一个）、四十条操作记录、每种日志二十条，另有一条正在进行的连接和两个登录会话。
- mock 登录（这些规则只存在于 mock 代码里）：
  - 密码都是 `mock`。内置用户 `admin`（管理员）和 `operator`（操作员）开着两步验证：验证码填任意 6 位数字（`000000` 除外），恢复码填任意值（`BAD` 除外）。`viewer`（只读）直接进。
  - 别的用户名用密码 `mock` 登录，会变成一个操作员。`newbie` 是要走首次设置（改密码、开两步验证）的操作员。
  - 用户名 `locked`、`ratelimit` 分别模拟 15 秒的 `locked` 和 `rate_limited`；连续输错 5 次锁 15 秒。
  - 在界面上新建的用户用它的临时密码登录。
- mock SDK：`openDesktop` 800 毫秒后进 `connected`，在 canvas 上画会动的测试图（色条 + 当前时间），每秒回调一次 `onStats`；`openTerminal` 往 container 里写几行文字并回显输入；`mountMedia` 直接 `connected`。
- 地址栏参数，用来检查各种状态的样子：

| 参数 | 作用 |
|---|---|
| `?mock=busy`、`auth`、`unreachable`、`consent` | 连接分别走「有人在用」「密码不对」「连不上」「要输 6 位数字」；参数留在地址栏里就一直生效 |
| `?mockUser=<用户名>` | 打开页面时直接以这个用户登录 |
| `?mockReauth=1` | 下一个敏感操作要求再验证一次 |
| `?mockFailGetDevice=once` | 让一次设备刷新失败，看旧数据提示 |
| `?mockNoPowerOn=<设备 id>` | 这台设备不提供「开机」 |
| `?mockHttps=1` | 假装部署在 HTTPS 上（不显示明文提示条），用于截图 |
| `?mockFailFilters=1` | 让设备清单和用户清单读取失败 |
| `?mockSize=<宽>x<高>` | 假远程桌面的分辨率 |

- 正式构建（不带 `VITE_MOCK`）的产物里不能出现 mock 代码。做法固定：`src/api/mock/index.ts` 和 `src/sdk/mock.ts` 各自在模块顶层写一句 `console.info('AMT_MOCK_BUILD')`；`main.tsx` 只在 `import.meta.env.VITE_MOCK === '1'` 的分支里用动态 `import()` 引入它们。检查方法：正式构建的产物里搜不到 `AMT_MOCK_BUILD` 这个字符串。

## 10. 不要做的事

1. 不直接开 WebSocket，不引用 `web/` 里的任何文件。流只通过 SDK。
2. 界面的改动放在 `app/` 里。需要新接口或新字段时，先改接口契约（`contract/contract.ts` 和[接口契约](api.md)），再改前后端。
3. 页面、测试、注释、提交信息里不写任何真实密码。测试和 mock 里的假密码就叫 `mock`。
4. 不为了让某个状态「看起来对」而写死样式或数据（见第 0 节）。
5. 不加第 1 节清单之外的依赖；要加，先讨论。
6. 不引用外部地址。
7. 不出现第二条竖着的菜单；不做一长条往下滚的页面。
8. 不用表情符号当图标。
9. 接口返回的字段不够用时，不自己编。那一处显示「—」或者不显示，再提出要补的字段。
