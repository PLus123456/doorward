<p align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt="">
</p>

<h1 align="center">Doorward</h1>

<p align="center">
  自托管的 Intel® AMT 网页跳板机。远程桌面、串口终端、开关机和启动选项，都放在一个要登录、
  要两步验证、全程有操作记录的入口后面。
</p>

<p align="center">
  <a href="https://github.com/PLus123456/doorward/actions/workflows/ci.yml"><img src="https://github.com/PLus123456/doorward/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-0F766E" alt="许可证：Apache-2.0"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2020.19-0F766E" alt="Node.js 20.19 或更新">
</p>

<p align="center"><a href="README.md">English</a> · <b>简体中文</b></p>

![设备概览](docs/assets/screenshots/overview.png)

## 为什么做这个

[MeshCommander](https://github.com/Ylianst/MeshCommander) 是很好用的 AMT 控制台，但它自带的网页服务是给一个人用的：
谁能访问它，谁就能借它连到任意主机的任意端口；设备密码也存在浏览器里。Doorward 保留了 MeshCommander 的 AMT
协议代码，在外面加了一层加固过的服务端。

- **登录要两步验证。** 密码加验证器里的动态码。三种角色：管理员、操作员、查看者。会话有闲置超时和最长期限，
  改敏感设置前要再验证一次身份。
- **密码只在服务端。** AMT 密码用 AES-256-GCM 加密保存，密钥放在数据目录之外，永远不发给浏览器。
- **没有开放转发。** 电源、状态、硬件、事件日志这些 WS-Man 调用由服务端自己完成。只有远程桌面、串口终端和镜像挂载
  的数据流经服务端中转，而且要凭 30 秒内有效、只能用一次的票据，票据绑定用户、会话、设备和连接类型，目标地址还必须在白名单里。
- **操作记录。** 登录、电源操作、连接、配置修改和被拒绝的请求都写进只能追加、用 HMAC 链防篡改的记录，可以离线校验，也能导出 CSV。
- **常用功能都在。** 开机、关机、重启和启动选项（BIOS、PXE、镜像启动），带 Ctrl+Alt+Del、特殊按键和粘贴文字的远程桌面，
  串口终端，ISO 和软盘镜像挂载，硬件信息，AMT 事件日志。不常用的 AMT 设置保留为 MeshCommander 原版页面，只给管理员用。

## 工作方式

```mermaid
flowchart LR
  B[浏览器] -- "HTTPS（登录、接口、数据流）" --> D[Doorward]
  D -- "WS-Man 16992 / 16993" --> A[AMT 设备]
  D -- "重定向 16994 / 16995<br>远程桌面 · 串口 · 镜像" --> A
```

浏览器只和 Doorward 通信。每个请求、每条数据流都要先过会话、角色和设备白名单的检查，Doorward 才会去连设备。
具体要求和测试方法见[安全模型](docs/zh-CN/security.md)。

## 截图

| | |
|---|---|
| ![远程桌面](docs/assets/screenshots/desktop.png) | ![操作记录](docs/assets/screenshots/audit.png) |
| ![登录](docs/assets/screenshots/login.png) | <img src="docs/assets/screenshots/mobile.png" alt="手机布局" width="240"> |

## 本机试用

需要 Node.js 20.19 或更新版本。

```bash
git clone https://github.com/PLus123456/doorward.git
cd doorward
npm --prefix server ci --ignore-scripts
npm --prefix server run build        # 生成只给管理员用的原版高级页
npm --prefix app ci
npm --prefix app run build
node tools/demo.mjs
```

打开 <http://127.0.0.1:3010>（要用 `127.0.0.1`，不要用 `localhost`，来源检查是严格的）。演示会起一台模拟的 AMT 设备，
数据放在临时目录，一次性的管理员账号写在 `config/demo.local.json`。第一次登录要绑定验证器，和正式环境一样。

只改界面、不想起后端时，可以用内置的模拟数据：

```bash
cd app
VITE_MOCK=1 npm run dev
```

用户名填 `admin`、`operator` 或 `viewer`，密码 `mock`，验证码随便填六位数字。

## 部署

Doorward 以 systemd 服务（服务名 `amt-console`）运行在 Debian 或 Ubuntu 上，需要 Node.js 20.19 或更新版本。
请用 HTTPS 提供服务：可以直接配证书，也可以放在同一台机器的反向代理后面。

1. 在服务器上准备 `/etc/amt-console/config.json`（从 [`config/production.example.json`](config/production.example.json) 改）和 32 字节的主密钥。
2. 在构建机上运行 `bash tools/ops/deploy.sh --host <服务器> --identity <SSH 私钥>`。
3. 在服务器上用 `tools/admin.mjs` 创建第一个管理员，密码在终端里交互输入。
4. 登录，绑定两步验证，添加设备。

配置、证书、升级、备份恢复和账号恢复见[部署说明](docs/zh-CN/deployment.md)。

## 安全

威胁模型、各项要求和验证清单见 [docs/zh-CN/security.md](docs/zh-CN/security.md)。发现漏洞请按 [SECURITY.md](SECURITY.md) 私下报告。

部署前要知道的几件事：

- Doorward 到设备这一段，安全性取决于设备本身。只开了明文端口（16992/16994）的设备只有 AMT 的 HTTP 摘要认证保护，
  请把它们放在可信的管理网络里。
- 走 TLS 端口时，AMT 证书按受信任的 CA 校验，暂不支持固定自签证书的指纹。
- 如果你还在跑原版 MeshCommander 的服务，Doorward 上线后请把它停掉：它的开放转发会绕过这里的所有控制。

## 目录

| 路径 | 内容 |
|---|---|
| [`server/`](server) | Node.js 服务：HTTP 接口、会话、存储、操作记录、AMT 客户端、数据流中转 |
| [`sdk/`](sdk) | 远程桌面、终端、镜像数据流的浏览器 SDK（原生 ES 模块，不用构建） |
| [`app/`](app) | 网页界面（React 19、TypeScript、Vite） |
| [`contract/`](contract) | 接口和 SDK 共用的 TypeScript 类型 |
| [`tools/`](tools) | 演示、AMT 模拟器、管理员命令行、原版高级页构建、部署和备份脚本 |
| [`web/`](web) | MeshCommander 源码，用来构建原版高级页 |
| [`design/`](design) | 设计令牌 |
| [`docs/`](docs) | [接口](docs/zh-CN/api.md)、[安全](docs/zh-CN/security.md)、[部署](docs/zh-CN/deployment.md)、[界面规范](docs/zh-CN/ui-spec.md) |

## 开发

```bash
npm --prefix server test             # 后端测试（node:test）
npm --prefix app run typecheck
npm --prefix app test                # 界面测试（Vitest）
node tools/check-app.mjs             # 界面规则：令牌、存储、外部地址、正式构建
bash tools/ops/security-check.sh     # 后端全套测试加无头 Chrome 浏览器检查
```

提交 PR 前请看 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 现状

这是早期版本（0.1）。

- 界面目前只有简体中文，最欢迎的贡献是英文翻译。
- 测试都跑在自带的 AMT 模拟器上，真机（AMT 11 和 12）测试还在进行。
- 告警 Webhook 可以配置和发测试通知，但还没有事件会真正触发告警。

## 致谢和许可证

Doorward 基于 Ylian Saint-Hilaire 的 [MeshCommander](https://github.com/Ylianst/MeshCommander)（版权归 Intel Corporation，Apache-2.0）。
本仓库的第一个提交是原样导入，详情和附带的第三方代码见 [UPSTREAM.md](UPSTREAM.md) 和 [NOTICE](NOTICE)。

Doorward 以 [Apache License 2.0](LICENSE) 发布。

Intel、Intel AMT 和 Intel vPro 是 Intel Corporation 或其子公司的商标。Doorward 与 Intel 没有关联，也未获其认可。
*Doorward* 是英语里的古词，意思是守门人。
