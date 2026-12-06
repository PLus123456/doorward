# 部署与运维

[English](../deployment.md)

本页讲怎样把 Doorward（Intel® AMT 网页跳板机）部署到带 systemd 的 Debian 上，配置 HTTPS，创建第一个管理员，以及日常的账号恢复、备份、恢复和升级。也讲怎样在自己电脑上用假 AMT 试用。

服务名叫 `amt-console`。系统账户、目录和环境变量也用这个名字：

| 项 | 位置 |
|---|---|
| systemd 服务 | `amt-console.service`，单元文件是仓库里的 `tools/ops/amt-console.service` |
| 系统账户和组 | `amt-console`，没有登录 shell |
| 配置文件 | `/etc/amt-console/config.json`，由环境变量 `AMT_CONSOLE_CONFIG` 指定 |
| 主密钥 | `/etc/amt-console/master.key` |
| 程序 | `/opt/amt-console/releases/` 下每个版本一个目录，`/opt/amt-console/current` 指向在用的那个 |
| 数据 | `/var/lib/amt-console`（权限 0700）：用户、设备、加密的凭据、设置、操作记录 |
| 日志 | systemd 日志：`journalctl -u amt-console.service` |

不另外配置时，服务监听 3010 端口。

## 1. 环境要求

| 机器 | 要求 |
|---|---|
| 服务器 | 带 systemd 的 Debian。Node.js 20.19.2 或更新，装在 `/usr/bin/node`（服务单元写死了这个路径）。部署脚本要能用密钥以 root 身份 SSH 登录。能访问各台设备的 AMT 端口：16992 和 16994，用 TLS 时是 16993 和 16995 |
| 构建机（Linux 或 macOS） | Node.js 20.19.2 或更新，npm、bash、tar、ssh，以及一份仓库代码 |

## 2. 本机试用

演示模式在本机回环地址上运行 Doorward，连一台假 AMT，不碰真实硬件。在仓库根目录运行：

```sh
(cd server && npm ci --ignore-scripts)
(cd app && npm ci && npm run build)
node tools/demo.mjs
```

- 打开 http://127.0.0.1:3010。地址要一字不差：`Host` 头必须和配置的站点地址一致，用 `localhost` 会被拒。想换端口，设环境变量 `AMT_DEMO_PORT`。
- 演示账号：第一次运行时随机生成，写在 `config/demo.local.json`（权限 0600），以后重复使用。用里面的 `username` 和 `password` 登录。
- 默认要求两步验证，第一次登录要用验证器 App 扫码。
- 设备清单里有一台假设备「本地模拟工作站」，地址 192.0.2.10。它的 WS-Man 和重定向服务跑在本机的 Unix socket 上，不走网络。
- 数据放在临时目录，按 Ctrl+C 停止时删掉。每次都从空数据开始，两步验证也要重新设置。
- 演示用明文 HTTP，界面会常驻明文提示。
- SDK 演示页在 `/sdk/demo/`，只在演示模式下提供。没构建 `app/dist` 时，首页只有一句提示和这个链接。
- 「高级」里的原版页面要另外构建：`(cd server && npm run build)`，产物在 `server/dist/legacy/`。

## 3. 选 HTTPS 方式

Doorward 要跑在 HTTPS 上，有两种方式：

| | 直连 HTTPS | 反向代理 |
|---|---|---|
| TLS 在哪里终结 | Doorward 自己（`tls.certFile`、`tls.keyFile`） | 同一台服务器上的反向代理，例如 nginx |
| `host` | 客户端访问的 IP，或 `0.0.0.0` | `127.0.0.1` 或 `::1` |
| `trustProxy` | 不写 | `true` |
| `port` | 1024 以上（服务单元不给任何特权，绑不了低端口） | 任意空闲端口，只有反向代理会连它 |
| 登录限速用的来源地址 | TCP 连接的对端地址 | 反向代理写入的 `X-Forwarded-For` |

`tls` 和 `trustProxy` 不能同时用。两种方式下，`origin` 都必须是浏览器实际访问的地址：`Host` 头对不上的请求一律被拒。

没有 `tls` 也没有 `trustProxy` 时，只有写了 `"allowHttp": true` 才能启动。这只适合本机测试：密码和远程画面明文传输，cookie 没有 `Secure` 和 `__Host-` 前缀，界面常驻明文提示。

### 3.1 直连 HTTPS

```json
{
  "host": "192.0.2.20",
  "port": 3010,
  "origin": "https://192.0.2.20:3010",
  "tls": {
    "certFile": "/etc/amt-console/tls.crt",
    "keyFile": "/etc/amt-console/tls.key"
  },
  "dataDir": "/var/lib/amt-console",
  "keyFile": "/etc/amt-console/master.key",
  "allowedTargets": [{ "address": "192.0.2.10", "ports": [16992, 16994] }]
}
```

- 证书和私钥用绝对路径，`amt-console` 账户要能读这两个文件。没有自己的 CA 时，见 4.4「自签证书」。
- 启动时 systemd 会按这份配置探测 `/healthz`，并核对服务出示的证书就是 `tls.certFile`，所以自签证书也能通过检查。

### 3.2 反向代理

```json
{
  "host": "127.0.0.1",
  "port": 3010,
  "origin": "https://amt.example.test",
  "trustProxy": true,
  "dataDir": "/var/lib/amt-console",
  "keyFile": "/etc/amt-console/master.key",
  "allowedTargets": [{ "address": "192.0.2.10", "ports": [16992, 16994] }]
}
```

对反向代理的要求：

- 跑在同一台服务器上，转发到 `127.0.0.1:3010`。Doorward 只接受从本机回环地址转进来的请求。
- 保留站点的 `Host`。
- 写入一个（只能一个）`X-Forwarded-Proto: https`。
- 用它确认的单个客户端 IP **覆盖** `X-Forwarded-For`。这个头缺失、有多个地址或格式不对时，这类请求在登录限速里都算同一个来源，一个人猜密码就会把所有人锁在外面。
- 转发 WebSocket 升级。

nginx 示例：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name amt.example.test;
    ssl_certificate     /etc/nginx/tls/amt.example.test.crt;
    ssl_certificate_key /etc/nginx/tls/amt.example.test.key;

    location / {
        proxy_pass http://127.0.0.1:3010;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        # 流可能很久没有数据，服务端不发心跳
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
```

## 4. 准备服务器

### 4.1 Node.js

```sh
sudo apt install nodejs
node --version
```

版本要 20.19.2 或更新。

### 4.2 主密钥

主密钥用来加密存着的凭据，操作记录哈希链的密钥也由它派生。数据只能用创建它的那把密钥打开。新安装在第一次启动前生成一次：

```sh
sudo install -d -m 0755 /etc/amt-console
sudo sh -c '
    test ! -e /var/lib/amt-console || exit 1
    umask 077
    set -C
    head -c 32 /dev/urandom > /etc/amt-console/master.key
'
```

- 数据目录已经存在时脚本直接退出；`set -C` 防止覆盖已有的密钥。已有数据要用最初的那把密钥。
- 主密钥必须是 root 所有的 32 字节原始数据，权限 0600 或 0400。systemd 以凭据（`LoadCredential=`）的方式把它交给服务，服务账户不直接读这个文件。
- 备份里不含主密钥。另找一处有访问保护的地方存一份：恢复时要用同一把密钥。

### 4.3 系统账户

部署脚本会创建 `amt-console` 账户和组。只有在首次部署前就需要这个组时（比如 TLS 私钥、含令牌的配置文件要给它读），才先自己建，参数和脚本一样：

```sh
sudo groupadd --system amt-console
sudo useradd --system --gid amt-console --home-dir /var/lib/amt-console \
    --no-create-home --shell /usr/sbin/nologin amt-console
```

### 4.4 自签证书

直连 HTTPS 又没有自己的 CA 时，给客户端访问的 IP 签一张 EC P-256 自签证书。有效期不超过 825 天：macOS 和 iOS 不接受有效期更长的服务器证书。

```sh
sudo openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc \
    -keyout /etc/amt-console/tls.key -out /etc/amt-console/tls.crt \
    -days 825 -subj "/CN=192.0.2.20" \
    -addext "subjectAltName=IP:192.0.2.20" \
    -addext "basicConstraints=critical,CA:FALSE" \
    -addext "keyUsage=critical,digitalSignature" \
    -addext "extendedKeyUsage=serverAuth"
sudo chown root:amt-console /etc/amt-console/tls.key /etc/amt-console/tls.crt
sudo chmod 0640 /etc/amt-console/tls.key
sudo chmod 0644 /etc/amt-console/tls.crt
```

- `192.0.2.20` 换成服务器的 IP，和配置里的 `host`、`origin` 一致。
- 客户端用主机名访问时，把主机名也写进 SAN，例如 `subjectAltName=IP:192.0.2.20,DNS:amt.example.test`。
- 私钥属组是 `amt-console`、权限 0640，服务账户能读，别人不能。这一步要求组已经存在（见 4.3）。
- `-noenc` 需要 OpenSSL 3.0 或更新；更旧的版本用 `-nodes`。
- 在每台客户端上把 `tls.crt` 设为信任之前，浏览器会提示证书不受信任。

### 4.5 配置文件

照第 3 节的某个示例写 `/etc/amt-console/config.json`，仓库里的 `config/production.example.json` 也可以当起点。部署脚本会检查：

- 配置目录和文件都归 root 所有，组和其他人不能写；
- `amt-console` 账户能读这个文件。

文件里没有秘密时用 0644。`webhookUrl` 里带令牌时，改成 root 所有、`amt-console` 组可读，权限 0640。

```sh
sudo install -m 0644 -o root -g root config.json /etc/amt-console/config.json
```

## 5. 配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `host` | `127.0.0.1` | 监听地址，必须是 IP。用 `trustProxy` 时只能是 `127.0.0.1` 或 `::1` |
| `port` | `3010` | 监听端口，0–65535。自带的服务单元绑不了 1024 以下的端口 |
| `origin` | 由协议、`host`、`port` 拼出 | 浏览器访问的地址，例如 `https://amt.example.test`。有 `tls` 或 `trustProxy` 时协议是 `https`，否则 `http`。不带路径，不带用户名密码。每个请求的 `Host` 头都要和它一致。`host` 是 `0.0.0.0`、在反向代理后面、或者不是客户端输入的地址时，一定要写 |
| `tls.certFile`、`tls.keyFile` | 不写 | PEM 证书和私钥的绝对路径，写了就是直连 HTTPS（TLS 1.2 起）。不能和 `trustProxy` 同时用 |
| `trustProxy` | `false` | 跑在同一台服务器的反向代理后面。`host` 要是回环地址，客户端地址取自 `X-Forwarded-For` |
| `allowHttp` | `false` | 允许明文 HTTP。既没有 `tls` 也没有 `trustProxy` 时必须写，只用于本机测试 |
| `dataDir` | 必填 | 数据目录的绝对路径，权限 0700。用自带的服务单元时写 `/var/lib/amt-console` |
| `keyFile` | 必填 | 主密钥的绝对路径，不能在 `dataDir` 里面。systemd 下服务改从凭据 `master.key` 读，但这个字段仍要写 |
| `allowedTargets` | `[]` | 允许连接的 AMT，格式 `[{ "address": …, "ports": […] }]`。`address` 是 IP 或 CIDR 网段，`ports` 不能为空。要同时放 WS-Man 端口（16992，用 TLS 时 16993）和远程桌面、串口、镜像用的重定向端口（16994，用 TLS 时 16995）。列表为空时一台设备也加不了 |
| `allowDestructiveOperations` | `false` | 允许取消配置、安全擦除、平台擦除一类的破坏性操作 |
| `webhookUrl` | `""` | 告警通知的完整 `http` 或 `https` 地址，可以带路径和查询参数；不能带用户名密码和 `#`，最长 2048 字符。空串表示不用 |
| `webhookOrigin` | 不写 | 旧写法，只接受站点根地址。有 `webhookUrl` 时忽略它 |
| `auditMaxBytes` | `33554432`（32 MiB） | 主操作记录的大小上限，4096 到 1073741824 字节 |
| `auditRetentionDays` | `365` | 操作记录保留天数，1–3650 |
| `maxBodyBytes` | `65536`（64 KiB） | 请求体上限，1024 到 1048576 字节 |
| `devicePollIntervalMs` | `30000` | 后台多久读一次每台设备的电源状态，1000 到 3600000 毫秒 |
| `relay` | `{}` | 流的限额，见下表 |
| `mode`、`localFake` | `"production"`、不写 | 只给演示工具用，正式配置不要写 |

`relay` 里的字段，每个值都是不小于 1 的整数：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `ticketMs` | `30000` | 流票据的有效期 |
| `connectTimeoutMs` | `10000` | 建立一条流的时限 |
| `consentTimeoutMs` | `120000` | 等用户输入对面屏幕上 6 位数字的时限 |
| `maxPerUser` | `4` | 每个用户同时开的流 |
| `maxPerDevice` | `4` | 每台设备同时开的流 |
| `maxPayload` | `1048576` | WebSocket 单条消息的最大字节数，不超过 4194304 |

不认识的字段会被忽略。值不合法时服务起不来，原因写在日志里（见第 9 节）。

告警通知的地址只能写在配置文件里。管理员在网页「设置 → 安全」里打开「告警通知（Webhook）」，并可以发一条测试。通知只发往配置的地址，遇到重定向就停。改了或删了 `webhookUrl` 再重启，通知会自动关掉，要管理员重新打开。目前只会发测试通知，还没有事件会触发告警。

## 6. 发布

### 6.1 准备构建机

```sh
(cd server && npm ci --ignore-scripts)
(cd app && npm ci && npm run build)
```

- 第一条把锁定的依赖装进本机 npm 缓存；部署脚本离线从缓存安装后端的运行时依赖。
- 第二条把前端构建到 `app/dist`，部署脚本把它打进发布包。高级控制台（原版页面）由部署脚本自己构建。

首次发布前：

- 把服务器的 SSH 主机密钥加进 `known_hosts`，脚本会严格校验主机密钥；
- SSH 私钥要能不经提示直接使用；有口令的先加进 `ssh-agent`。

### 6.2 发布到服务器

```sh
bash tools/ops/deploy.sh --host <主机> --identity <SSH 私钥路径>
```

脚本以 `root@<主机>` 登录，然后：

1. 检查配置文件和主密钥，需要时创建 `amt-console` 账户和组；
2. 把新版本解包到 `/opt/amt-console/releases/` 下的新目录；
3. 安装服务单元，原子地把 `/opt/amt-console/current` 切到新版本；
4. 重启并启用 `amt-console.service`。

服务起不来时，脚本恢复上一个版本和服务单元；原来在运行的，再把旧版本启动起来。`/healthz` 15 秒内没有正常应答就算启动失败。

首次发布后服务里还没有用户，接着创建第一个管理员。

### 6.3 本机演练

```sh
exercise_dir=$(mktemp -d)
bash tools/ops/deploy.sh --local "$exercise_dir"
bash tools/ops/security-check.sh
```

- `--local` 打出同样的发布包，解包到指定目录，`current` 指向解包后的版本。不涉及 systemd。
- `security-check.sh` 构建高级控制台、跑后端测试；有 Chrome 或 Chromium 时再跑浏览器里的 CSP 检查，找不到浏览器时用 `AMT_CHROME` 指定程序路径。
- 测试只用回环地址、临时目录和假 AMT。管理员命令的测试要用 `python3` 打开一个终端。

## 7. 创建第一个管理员

在服务器上运行，需要 root 权限。`amt_admin` 函数在一个临时的 systemd 单元里，以 `amt-console` 账户运行 `tools/admin.mjs`，主密钥作为受保护的凭据传进去，这样数据目录里的文件归属不会乱。

```bash
amt_admin() {
  local amt_action=$1
  shift
  sudo systemd-run --pty --wait --collect \
    --property=User=amt-console --property=Group=amt-console --property=UMask=0077 \
    --property=LoadCredential=master.key:/etc/amt-console/master.key \
    /usr/bin/node /opt/amt-console/current/tools/admin.mjs "$amt_action" /etc/amt-console/config.json "$@"
}

sudo systemctl stop amt-console.service
amt_admin init consoleadmin
sudo systemctl start amt-console.service
```

- 把 `consoleadmin` 换成你要的用户名：3 到 32 位小写字母或数字。后面可以再跟一个显示名。
- 密码在终端里输入两次，输入时不显示。至少 10 位，不能和用户名相同。
- 命令要拿数据目录的写锁，所以先停服务。
- `init` 只在还没有任何用户时能用。

然后打开 `origin` 的地址登录。默认要求两步验证，第一次登录会要求设置，并显示一次恢复码。

## 8. 恢复账号

先停服务，用第 7 节的 `amt_admin` 运行下面的命令，再启动服务。要设密码的命令会在终端里让你输两次。

| 命令 | 效果 |
|---|---|
| `amt_admin unlock <用户名> [来源 IP]` | 清除这个账号关联的登录失败计数。加上来源 IP 时只解锁这个来源，这个来源自己的计数也一起清掉 |
| `amt_admin reset-password <用户名>` | 设新密码，撤销这个账号的会话和待完成的登录 |
| `amt_admin reset-totp <用户名>` | 清除两步验证和恢复码，撤销这个账号的会话和待完成的登录。系统要求两步验证时，下次登录要重新设置 |
| `amt_admin create-admin <用户名> [显示名]` | 再建一个管理员，用户名必须没用过 |

这些操作都会写进操作记录。

## 9. 检查安装

- `systemctl status amt-console.service` 看服务在不在运行。
- 在服务器上运行 `bash /opt/amt-console/current/tools/ops/security-check.sh --systemd`：核对主进程是不是 `amt-console` 账户，并输出 `systemd-analyze security` 的结果。
- 校验操作记录的哈希链：先停服务，免得碰上正在写的记录，再运行

```sh
sudo /usr/bin/node /opt/amt-console/current/tools/verify-audit.mjs --config /etc/amt-console/config.json
```

服务往 systemd 日志里每行写一个 JSON 对象（`journalctl -u amt-console.service`）。运行中的事件有 `service.start`、`service.stop`、`audit.write_failed`、`amt.auth_failed` 等。启动失败时，`service.start_failed` 这一条带 `reason`：

| `reason` | 含义 |
|---|---|
| `config_missing`、`config_unreadable`、`config_json`、`config_invalid` | 配置文件不存在、读不了、不是合法 JSON，或者有字段不合法 |
| `key_missing` | 没有主密钥。新安装要先生成；已有数据要还原最初的那把 |
| `key_permissions`、`key_size` | 主密钥权限要是 0600 或 0400（或者是 systemd 凭据），内容正好 32 字节 |
| `key_mismatch` | 数据目录是用另一把主密钥建的 |
| `data_dir_mode`、`data_file_mode` | 数据目录权限要是 0700，数据文件要是 0600 |
| `lock_busy` | 已有进程在用数据目录，比如一条管理员命令 |
| `audit_open` | 操作记录或它的检查点打不开或校验不过 |
| `transport_config` | 建不了监听服务，检查证书、私钥和 HTTPS 设置 |
| `listen_busy`、`listen_address`、`listen_denied` | 端口被占用；本机没有这个地址；没有权限绑定（比如 1024 以下的端口） |
| `service_setup` | 设备管理或流转发起不来，比如 `allowedTargets` 或 `relay` 写错了 |

操作记录写不进去时，`/healthz` 返回 503。

## 10. 备份

先停服务，让状态和操作记录保持一致。备份命令会检查操作记录，并拿同一把数据写锁。

```sh
sudo systemctl stop amt-console.service
sudo install -d -m 0700 /var/backups/amt-console
sudo /usr/bin/node /opt/amt-console/current/tools/ops/backup.mjs \
    /var/lib/amt-console "/var/backups/amt-console/$(date -u +%Y%m%dT%H%M%SZ).amtbak" \
    /etc/amt-console/master.key
sudo systemctl start amt-console.service
```

- 归档用主密钥派生的密钥加密，并校验完整性。恢复时要用同一把主密钥。
- 归档里有：用户、设备、加密的凭据、设置、主操作记录链、匿名被拒请求的记录链，以及已登录用户被拒请求的检查点。
- 归档里没有主密钥、证书和服务配置，这些另外保存。
- 会话不保留，恢复后所有人重新登录。

已登录用户的被拒请求按账号、来源和类别在一分钟窗口内合并，存在单独的检查点里：最多 4 MiB，只留最近记过被拒请求的 128 个账号，每个账号最多 8 KiB。正常停服务时会保存当前窗口；进程异常退出时，最近一次写检查点之后的合并计数可能丢失。

## 11. 恢复

先恢复 root 管理的服务配置和原来的主密钥，再把归档恢复到一个还不存在的目录。命令先验证归档、校验操作记录，最后才建出这个目录。

```sh
sudo /usr/bin/node /opt/amt-console/current/tools/ops/restore.mjs \
    <备份文件> /var/lib/amt-console-restored /etc/amt-console/master.key
sudo chown -R amt-console:amt-console /var/lib/amt-console-restored
```

准备好后停服务，交换目录：

```sh
sudo systemctl stop amt-console.service
sudo mv -T /var/lib/amt-console /var/lib/amt-console-before-restore
sudo mv -T /var/lib/amt-console-restored /var/lib/amt-console
sudo systemctl start amt-console.service
```

原目录留到重新登录、设备清单和连接测试都通过为止。出了问题，先停服务，把恢复出来的目录挪到别处，再把原目录移回 `/var/lib/amt-console`，启动服务。

演练恢复时，用临时目录代替上面的路径，参数还是这三个。

## 12. 升级

1. 按第 10 节单独做一次备份。
2. 在构建机上更新代码，重新运行 `(cd server && npm ci --ignore-scripts)` 和 `(cd app && npm ci && npm run build)`。
3. 运行 `bash tools/ops/deploy.sh --host <主机> --identity <SSH 私钥路径>`。

每个版本放在自己的目录里，启动失败会自动回到上一个版本和服务单元。旧版本留在 `/opt/amt-console/releases/`，不用的可以删，但不要删 `current` 指向的那个。

## 13. 加固

### 13.1 IP 白名单

客户端和设备的地址固定时，可以用 systemd drop-in 把服务能连的地址限死。`allowedTargets` 仍然对每条连接单独校验。

```ini
# /etc/systemd/system/amt-console.service.d/ip-allow.conf
[Service]
IPAddressDeny=any
IPAddressAllow=localhost
# 客户端和监听地址（只有直连 HTTPS 需要）
IPAddressAllow=192.0.2.0/24
# AMT 设备
IPAddressAllow=198.51.100.10 198.51.100.11
```

```sh
sudo systemctl daemon-reload
sudo systemctl restart amt-console.service
```

- 保留 `localhost`：反向代理走回环地址；`host` 不是具体地址时，启动检查也走回环地址。
- 直连 HTTPS 且 `host` 是具体地址时，也要放行这个地址，启动检查会连它。
- 用了告警通知的话，也要放行通知地址。
- drop-in 在升级后仍然有效，部署脚本只替换主单元文件。

### 13.2 停掉原版 MeshCommander 的转发

如果你还在跑原版 MeshCommander 的转发服务，Doorward 上线后把它停掉：它的开放转发（`/webrelay.ashx`）能连任意主机的任意端口，会绕过白名单。
