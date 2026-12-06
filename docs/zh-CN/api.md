# 接口契约

[English](../api.md)

Doorward 是一个自托管的 Intel® AMT 网页跳板机。本页写它的前端（`app/`）和后端之间的接口：路径、权限、错误码和约定。字段类型在 [`contract/contract.ts`](../../contract/contract.ts)，本页不重复。

- 版本：v1。
- 改接口时，同时更新 `contract/contract.ts`、本文和英文版。

## 1. 总则

- 所有接口在 `/api/` 下，请求和响应都是 JSON（UTF-8）。带请求体时发 `Content-Type: application/json`。
- 请求体超过 `maxBodyBytes`（默认 64 KiB）返回 413，不是 JSON 返回 415，错误码都是 `validation`。
- 时间一律是 `ISODate`（UTC）。
- 不开 CORS，只有同源页面能调用。
- **会话**：登录成功后，服务端下发 HttpOnly 的会话 cookie。前端不读、不写、不存 cookie，也不把任何凭据放进 `localStorage`。
- **CSRF**：GET 以外的请求都要带请求头 `X-CSRF-Token`，值是 `SessionInfo.csrfToken`。`POST /api/auth/login` 和 `POST /api/auth/totp` 那时还没有会话，例外。服务端另外校验 `Origin`（没有 `Origin` 时看 `Sec-Fetch-Site`），不对返回 403 `csrf`。
- **Host**：每个请求的 `Host` 头必须和配置里的 `origin` 一致，不一致返回 403 `forbidden`。
- **错误**：非 2xx 一律返回 `ApiError`：`error` 是稳定的英文代号（见第 8 节），`message` 是给人看的中文。429 带 `retryAfterSec` 和 `Retry-After` 头；422 可能带 `fields`（字段名 → 原因）。前端统一处理下面几种，其余把 `message` 显示出来：

| 响应 | 前端怎么做 |
|---|---|
| 401 `unauthenticated` | 跳到登录页 |
| 403 `setup_required` | 跳到首次设置页（改密码或开两步验证） |
| 403 `reauth_required` | 弹窗再验证一次身份（第 2 节），成功后把原请求重发一遍 |
| 429 | 显示 `message`，按 `retryAfterSec` 倒计时 |

- **权限写法**：「登录」= 任何已登录用户；「操作员+」= operator 和 admin；「管理员」= admin。权限由服务端判断，前端藏按钮只是为了界面干净。
- **分页**：带 `page`、`pageSize` 的接口返回 `Page<T>`。`page` 从 1 开始，`pageSize` 默认 15，最大 100。
- **刷新**：不做服务端推送，用轮询。设备清单 10 秒一次；打开的设备 5 秒一次；点了电源动作之后 2 秒一次、持续 30 秒；页面不可见时暂停（电源动作后的那 30 秒除外）。
- **健康检查**：`GET /healthz` 不在 `/api/` 下，不需要登录，不含业务数据，给部署脚本和 systemd 用。正常返回 200 `{ "ok": true }`；操作记录写不进去时返回 503 `{ "ok": false }`。

## 2. 登录与账户

| 方法和路径 | 权限 | 请求 | 成功 | 常见错误 |
|---|---|---|---|---|
| `POST /api/auth/login` | 无 | `{ username, password }` | 200 `LoginStep` | 401 `bad_credentials`、429 `locked`、429 `rate_limited` |
| `POST /api/auth/totp` | 密码已通过 | `{ code }` 或 `{ recoveryCode }` | 200 `{ next: 'done' }` | 401 `bad_code`、429 `locked` |
| `POST /api/auth/logout` | 登录 | — | 204 | |
| `GET /api/session` | 登录 | — | 200 `SessionInfo` | 401 `unauthenticated` |
| `POST /api/session/touch` | 登录 | — | 204 | 401 `unauthenticated` |
| `POST /api/account/password` | 登录 | `{ current, next }` | 204 | 401 `bad_credentials`、422 `weak_password` |
| `POST /api/account/totp/setup` | 登录 | — | 200 `TotpSetup` | 409 `not_available`（已经开了） |
| `POST /api/account/totp/enable` | 登录 | `{ code }` | 200 `{ recoveryCodes: string[] }` | 401 `bad_code` |
| `POST /api/account/totp/disable` | 登录 | `{ password, code }` | 204 | 409 `totp_required`（系统强制两步验证时不能关） |
| `POST /api/account/reauth` | 登录 | `{ password, code }`（`code` 也可以换成 `recoveryCode`） | 204 | 401 `bad_credentials`、401 `bad_code`、429 `locked` |
| `GET /api/account/sessions` | 登录 | — | 200 `LoginSession[]` | |
| `DELETE /api/account/sessions/:id` | 登录（只能删自己的） | — | 204 | 404 `not_found` |

- `login` 返回 `{ next: 'totp' }` 时还没有会话，要在 5 分钟内再调 `totp`。
- `bad_credentials` 不区分是用户名错还是密码错。
- `Me.mustChangePassword` 或 `Me.mustEnrollTotp` 为 true 时，除 `/api/account/*`、`GET /api/session`、`POST /api/session/touch` 和 `logout` 外，其余接口一律 403 `setup_required`。
- 恢复码只在 `totp/enable` 的响应里出现一次，共 10 个。
- 改密码后，这个用户的所有会话失效，他开着的流全部断开；发起修改的浏览器换一个新会话继续登录。新密码不能和当前密码一样。
- **闲置**：会话闲置多久过期由 `Settings.idleTimeoutMin` 定，登录后最长能用多久由 `Settings.maxSessionHours` 定（`SessionInfo.expiresAt`）。算作「没闲置」的只有：登录、成功的非 GET 请求、`POST /api/session/touch`、挂着镜像的时候。页面定时刷新发的 GET 不算。前端在用户有键盘鼠标动作时调 `touch`，每分钟最多一次；没有动作就不调。闲置到期时会话失效，开着的流一起断开（`CloseInfo.reason` 是 `denied`）。
- **再验证一次**：用户管理、设备的增删改（包括改凭据）、改设置、关两步验证，这几类操作要求最近 5 分钟内验证过身份（登录算一次，`reauth` 成功算一次）。超过了返回 403 `reauth_required`。前端弹窗让用户输密码和验证码，调 `reauth`，成功后把原来的请求重发一遍。`reauth` 输错同样计入登录失败次数。

## 3. 设备

| 方法和路径 | 权限 | 请求 | 成功 | 常见错误 |
|---|---|---|---|---|
| `GET /api/devices` | 登录 | — | 200 `Device[]` | |
| `GET /api/devices/:id` | 登录 | 可选 `?fresh=1` 强制重读 | 200 `DeviceDetail` | 404 `not_found` |
| `POST /api/devices` | 管理员 | `DeviceInput`（`amtPassword` 必填） | 201 `Device` | 422 `validation`、422 `host_not_allowed`、409 `duplicate` |
| `PATCH /api/devices/:id` | 管理员 | `Partial<DeviceInput>` | 200 `Device` | 同上 |
| `DELETE /api/devices/:id` | 管理员 | — | 204 | 409 `busy`（有连接在用） |
| `POST /api/devices/:id/test` | 管理员 | — | 200 `DeviceTestResult` | |
| `POST /api/devices/:id/power` | 操作员+ | `{ action: PowerAction }` | 202 `{ accepted: true }` | 409 `not_available`、409 `busy`、502 `device_unreachable`、502 `amt_auth_failed` |
| `GET /api/devices/:id/hardware` | 登录 | — | 200 `Hardware` | 502 `device_unreachable` |
| `GET /api/devices/:id/events` | 登录 | `?page=1&pageSize=15` | 200 `Page<AmtEvent>` | 502 … |
| `GET /api/devices/:id/amt-audit` | 登录 | `?page=1&pageSize=15` | 200 `Page<AmtAuditRecord>` | 502 … |

- `Device.power` 和 `reachable` 是服务端后台定时读到的缓存值（默认每 30 秒读一次电源状态，配置项 `devicePollIntervalMs`），`checkedAt` 说明是什么时候读的。前端不要假设它是此刻的状态。
- `DeviceDetail.overview` 在有人打开设备时才读，缓存 30 秒；`?fresh=1` 强制重读。个别字段读不到时，按字段返回 `null` 或 `'unknown'`；整块读不到时 `overview` 为 null，原因在 `overviewError`。
- `power` 接口只表示「AMT 收下了这个命令」。机器真的变没变，看之后轮询到的 `power.state`。命令发出后，服务端自己会在 30 秒内每 2 秒读一次电源状态。同一台设备上一条电源命令没做完时，再发返回 409 `busy`。
- `availablePowerActions` 已经按当前用户的角色、当前电源状态和固件能力过滤好了，真正发送时服务端再查一次。前端只显示里面有的，不自己推断。
- AMT 密码**只写不读**：`DeviceInput.amtPassword` 能写进去，任何接口都读不出来；`Device.hasPassword` 只说明存没存。
- `DeviceInput.host` 只接受 IP 地址。端口默认 16992，`tls` 为 true 时默认 16993。地址和端口必须落在服务器配置的白名单里，否则 422 `host_not_allowed`。
- 存着的 AMT 密码被 AMT 拒绝（502 `amt_auth_failed`）后，服务端停止自动重试，直到有人改了凭据或调了 `test`。
- `Device.activeSessions` 列出这台设备上**所有人**的连接，任何登录用户都能看到（发电源命令之前要知道有没有别人在用）。非管理员看别人的连接时，`ip` 是空串。
- `events` 和 `amt-audit` 是 AMT 固件自己记的日志，不是 Doorward 的操作记录。

## 4. 操作记录与正在进行的连接

| 方法和路径 | 权限 | 请求 | 成功 |
|---|---|---|---|
| `GET /api/audit` | 登录（管理员看全部，其他人只看自己的） | `?page&pageSize&user&deviceId&type&since` | 200 `Page<AuditRecord>` |
| `GET /api/audit/export.csv` | 管理员 | 同上的筛选参数 | 200 `text/csv` 下载 |
| `GET /api/active-sessions` | 登录（管理员看全部，其他人只看自己的） | — | 200 `ActiveSession[]` |
| `DELETE /api/active-sessions/:id` | 管理员，或这条连接的本人 | — | 204 |

- `type` 可以是逗号分隔的多个 `AuditType`；`since` 是 ISODate。超过保留期（配置项 `auditRetentionDays`）的记录查不到。
- `advanced.op`：管理员在高级控制台里做的每一个写操作记一条，`details` 里写明对象和方法。
- 高级控制台的连接也算正在进行的连接（`kind` 是 `advanced`）。
- 同一时间只能有一个 CSV 导出，否则返回 429 `rate_limited`。

## 5. 用户与设置（管理员）

| 方法和路径 | 请求 | 成功 | 常见错误 |
|---|---|---|---|
| `GET /api/users` | — | 200 `User[]` | |
| `POST /api/users` | `UserInput` | 201 `{ user: User } & TempPassword` | 409 `duplicate`、422 `validation` |
| `PATCH /api/users/:id` | `{ displayName?, role?, disabled? }` | 200 `User` | 409 `last_admin`、409 `self_forbidden` |
| `POST /api/users/:id/reset-password` | — | 200 `TempPassword` | 409 `self_forbidden` |
| `POST /api/users/:id/reset-totp` | — | 204 | 409 `self_forbidden` |
| `DELETE /api/users/:id` | — | 204 | 409 `last_admin`、409 `self_forbidden` |
| `GET /api/settings` | — | 200 `Settings` | |
| `PATCH /api/settings` | `Partial<Settings>` | 200 `Settings` | 422 `validation` |
| `POST /api/settings/test-webhook` | — | 200 `{ ok: boolean, message: string }` | |
| `GET /api/system` | — | 200 `SystemInfo` | |

- 第一个管理员不在网页上建：在服务器上用命令行创建，密码在终端里输入（见[部署](deployment.md)）。没有默认账号，也没有默认密码。
- 新建用户和重置密码返回临时密码，只出现这一次。用临时密码登录的人 `mustChangePassword` 为 true；临时密码 72 小时没用就作废。
- 用户名是 3 到 32 位小写字母或数字。删掉的用户名不能再用（409 `duplicate`）。
- 不能删除、停用或降级最后一个正常的管理员（409 `last_admin`），也不能对自己做这些操作，或重置自己的密码和两步验证（409 `self_forbidden`）。
- 改角色或停用账号后，这个用户的会话全部失效，开着的流全部断开。
- 改设置后，按新的闲置时间和最长时长已经过期的会话立即失效。打开「强制两步验证」后，还没开两步验证的用户开着的流会被断开，之后他们要先开两步验证。
- `SystemInfo.allowedTargets` 的每一项带端口，例如 `"192.0.2.10:16992,16994"`。它来自服务器配置文件，网页上改不了。
- `Settings.notifyWebhookUrl`：通知地址写在服务器配置文件里（`webhookUrl`），任何接口都不返回它。通知开着时这个字段是一个公开标记（`https://configured-webhook.invalid/…`），关着时是空串。写入时传 `"configured"`、读到的标记或配置里的那个地址表示开启，传空串表示关闭；别的值返回 422 `validation`，`message` 说明原因。服务器没配置通知地址时不能开启。
- `test-webhook` 只往配置的地址发一条测试通知（4 秒超时，不跟随重定向）。目前没有别的事件会触发通知。

## 6. 流：远程桌面、串口终端、挂载镜像

这三样是持续的数据流，经 Doorward 的 WebSocket 转发到 AMT。**协议细节全部包在浏览器 SDK 里**（`sdk/`，接口是 `contract.ts` 里的 `AmtSdk`）。前端只调 `openDesktop`、`openTerminal`、`mountMedia`，不直接开 WebSocket，也不引用 `web/` 里的原版模块。

SDK 是一个不用预先构建的 ES 模块：`sdk/index.js`，类型在 `sdk/index.d.ts`。默认导出一个 `AmtSdk` 实例，也有具名导出 `amtSdk`。服务端也在 `/sdk/` 下提供这些 JS 文件。

约定：

- 转发按**设备 id** 建立，浏览器不提供主机和端口；AMT 的账号密码由服务端在流里代填，浏览器看不到。
- 每条流开始和结束都记入操作记录，并出现在 `ActiveSession` 里。
- 同一台设备上同一种流同时只能有一条（高级控制台除外）。另有每个用户、每台设备的并发上限（默认各 4 条）。超了就是 `busy`。
- AMT 要求用户同意时，远程桌面会进入 `consent` 状态：对面屏幕上显示 6 位数字，用户输入后才继续（`submitConsentCode`）。
- 镜像文件留在浏览器里，对面读到哪块传哪块。挂着镜像时会话不算闲置。
- 远程桌面的键盘鼠标由 SDK 挂在 canvas 上处理。前端给 canvas 设 `tabIndex=0`，不要监听全局键盘事件。
- 按键组合（`KeyCombo`）用小写，用 `+` 连接，修饰键是 `ctrl`、`alt`、`shift`、`win`。「特殊按键」菜单用到的组合 SDK 都支持：`esc` `f2` `f9` `f10` `f12` `del` `win` `alt+tab` `alt+f4` `ctrl+alt+f1` `ctrl+alt+f2` `ctrl+alt+f7`。
- 连接失败或断开时，`onState` 回调 `'closed'` 并带 `CloseInfo`。`message` 是可以直接给用户看的中文；`reason` 要准，别人占着是 `busy`，没权限或登录过期是 `denied`，连不上设备才是 `unreachable`：

| `reason` | 含义 |
|---|---|
| `user` | 用户自己断开 |
| `busy` | 别人正在用，或达到并发上限 |
| `auth` | AMT 不认存着的账号密码 |
| `unreachable` | 连不上设备 |
| `disabled` | AMT 上没开这项功能 |
| `denied` | 没权限，或登录过期（包括闲置到期） |
| `kicked` | 被管理员断开 |
| `timeout` | 超时 |
| `error` | 其他错误 |

SDK 内部用到两个接口，前端不直接调：

| 接口 | 说明 |
|---|---|
| `POST /api/stream-tickets` | 请求 `{ deviceId, kind }`，`kind` 是 `desktop`、`terminal`、`media`、`advanced` 之一；返回 `{ ticket, expiresAt }`。票据 30 秒内有效，只能用一次，绑定用户、会话、设备和来源。前三种要操作员+，`advanced` 只给管理员 |
| WebSocket `/api/stream?ticket=…` | 用票据升级成流，不接受子协议 |

## 7. 高级控制台（原版界面）

「高级」里的各项设置沿用 MeshCommander 原来的页面，由后端构建并托管，只有管理员能打开：

```
GET /legacy/?device=<设备 id>&panel=<面板号>&embed=1
```

- 只接受 `device`、`panel`、`embed` 三个参数，每个只能出现一次，否则 422 `validation`。
- `embed=1` 时不显示原版自己的顶栏和左侧菜单，只显示指定面板，自动连到这台设备（密码由服务端代填）。
- 前端用 `<iframe>` 嵌入这个地址，不改它里面的东西。
- 原版页面通过 `kind` 为 `advanced` 的流发 WS-Man 请求，服务端逐个检查：每个写操作记一条 `advanced.op`；取消配置、安全擦除一类的破坏性操作默认拦截（见[安全设计](security.md)的 S14）。
- 面板号（原版 `go(N)` 的 N）：网络设置 8、Internet 设置 17、安全设置 16、用户账户 11、System Defense 18、Agent Presence 19、事件订阅 22、唤醒闹钟 23、存储 21、脚本编辑器 20、WS-Man 浏览器 12。

## 8. 错误码

| `error` | HTTP | 含义 |
|---|---|---|
| `unauthenticated` | 401 | 没登录或登录过期 |
| `bad_credentials` | 401 | 用户名或密码不对（不区分是哪个错） |
| `bad_code` | 401 | 验证码或恢复码不对 |
| `forbidden` | 403 | 角色不够，或 `Host` 与配置不符 |
| `reauth_required` | 403 | 这一步要求最近验证过身份，先调 `reauth` |
| `csrf` | 403 | 缺 CSRF token 或来源不对 |
| `setup_required` | 403 | 要先改密码或先开两步验证 |
| `not_found` | 404 | |
| `duplicate` | 409 | 名字或地址已存在 |
| `busy` | 409 | 有人正在用 |
| `not_available` | 409 | 现在的状态下不能做这个动作 |
| `last_admin` | 409 | 不能删掉或降级最后一个管理员 |
| `self_forbidden` | 409 | 不能对自己做这个操作 |
| `totp_required` | 409 | 系统强制两步验证 |
| `validation` | 422 | 字段不合法，见 `fields`。请求体超限时是 413，不是 JSON 时是 415，WebSocket 握手不对时是 400 |
| `weak_password` | 422 | 密码太弱 |
| `host_not_allowed` | 422 | 地址不在配置文件允许的范围里 |
| `locked` | 429 | 输错太多次，被锁定 |
| `rate_limited` | 429 | 请求太频繁 |
| `device_unreachable` | 502 | 连不上这台 AMT |
| `amt_auth_failed` | 502 | AMT 不认存着的账号密码 |
| `amt_error` | 502 | AMT 返回了错误 |
| `internal` | 500 | 服务端出错。操作记录写不进去或服务正在停止时是 503 |
