# AMT 跳板机运维

## 本机演练

在 `amt-console/` 下使用 Node.js 20.19.2。部署脚本从 npm 本机缓存安装锁定的运行时依赖，生成高级控制台，并打包已有的 `app/dist`。首次在构建机安装依赖时可用 `(cd server && npm ci --ignore-scripts)` 准备缓存。

```sh
exercise_dir=$(mktemp -d)
bash tools/ops/deploy.sh --local "$exercise_dir"
bash tools/ops/security-check.sh
```

演练目录的 `current` 指向解包后的版本。安全测试使用回环地址、临时目录和假 AMT。管理员命令测试用 `python3` 的标准库打开临时终端。脚本有 Chrome 或 Chromium 时会运行浏览器验收。可用 `AMT_CHROME` 设置浏览器程序路径。

## Debian 安装

在已获准部署的主机上准备目录 `/etc/amt-console`、配置 `/etc/amt-console/config.json` 和独立的主密钥 `/etc/amt-console/master.key`。配置由 root 写入，专用账户需要能够读取。只含公开路径和地址时可用 `0644`。主密钥由 root 保管，权限 `0600` 或 `0400`，systemd 启动时将其交给专用账户。已有数据使用最初的密钥。新安装可在数据目录尚不存在时用以下命令生成密钥。

```sh
sudo install -d -m 0755 /etc/amt-console
sudo sh -c '
    test ! -e /var/lib/amt-console || exit 1
    umask 077
    set -C
    head -c 32 /dev/urandom > /etc/amt-console/master.key
'
```

下面是 HTTPS 反向代理模式的配置示例。将站点地址和 AMT 白名单换成实际值。`dataDir` 使用 systemd 为该服务管理的固定目录。

```json
{
  "host": "127.0.0.1",
  "port": 3010,
  "dataDir": "/var/lib/amt-console",
  "keyFile": "/etc/amt-console/master.key",
  "origin": "https://amt.example.test",
  "trustProxy": true,
  "allowedTargets": [{ "address": "192.0.2.10", "ports": [16992, 16994] }]
}
```

反向代理转发到 `127.0.0.1:3010`，保留站点的 `Host`，写入一个 `X-Forwarded-Proto: https`，同时转发 WebSocket 升级。代理必须用它确认的单个客户端 IP **覆盖** `X-Forwarded-For`。例如 nginx 使用 `proxy_set_header X-Forwarded-For $remote_addr;`。服务要求代理来自本机回环。头缺失、有多个地址或格式无效时，相关请求共用同一个来源的登录限速。

使用直连 HTTPS 时删除 `trustProxy`，设置 `tls.certFile`、`tls.keyFile`、监听 IP 和相匹配的 `origin`。证书和私钥用绝对路径，专用账户须能读这两个文件。内建启动检查会按该配置探测 `/healthz`。

在配置里用 `webhookUrl` 指定完整的 HTTP 或 HTTPS 接收地址，包括路径和查询参数。网页安全设置里的「告警通知（Webhook）」开关控制是否启用，保存后可发送测试。发送只使用服务器配置的地址，遇到重定向便停止。`webhookUrl` 优先于旧 `webhookOrigin`，设为空字符串即禁用。旧字段只批准站点根地址，使用子路径时请改用 `webhookUrl`。若地址包含令牌，将配置文件设为 root 所有、`amt-console` 组可读，权限为 `0640`。

直接升级时，服务在首次启动时将旧通知地址替换为不含地址或令牌的绑定标识。备份在写入归档前转换旧地址，恢复旧归档时在发布数据目录前完成转换。只有绑定与当前配置一致时才保留启用状态。更换或移除地址后重启，通知会关闭，更换后可在网页重新启用。设置接口在启用时返回供旧客户端回存的公开标记，关闭时返回空串。标记不包含接收地址，也不会被用作发送目标。客户端可用 `notifyWebhookUrl: "configured"` 显式启用，或传空串关闭。

升级现有安装前，先按下文「备份」单独制作数据快照。在构建机上确认目标主机的 SSH 主机密钥已登记，SSH 私钥可以由 ssh-agent 使用，再运行发布。

```sh
bash tools/ops/deploy.sh --host <主机> --identity <SSH私钥路径>
```

脚本在 Debian 创建 `amt-console` 专用账户，将新版本放入 `/opt/amt-console/releases/`，原子切换 `current`，并启动 `amt-console.service`。启动失败时脚本尝试恢复上一个版本和服务单元。

在部署主机由 root 执行下面的命令。临时 systemd 单元用受保护的凭据读取主密钥，同时以 `amt-console` 专用账户写入文件。创建账号及重置密码时在终端输入两次密码，输入内容会隐藏。将示例用户名 `consoleadmin` 换成实际用户名。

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

恢复已有账号时，同样先停服务，用上面的 `amt_admin` 运行所需命令，再启动服务。

| 命令 | 效果 |
| --- | --- |
| `amt_admin unlock consoleadmin` | 清除账号关联的登录计数。末尾可加一个来源 IP，将解锁范围限定到该来源。该来源的独立计数也会清除。 |
| `amt_admin reset-password consoleadmin` | 设置新密码，撤销该账号的会话和待验证的登录。 |
| `amt_admin reset-totp consoleadmin` | 清除两步验证及恢复码，撤销该账号的会话和待验证的登录。系统要求两步验证时，重新登录后要重新设置。 |
| `amt_admin create-admin consoleadmin` | 再创建一个管理员，用户名须尚未使用。末尾可加显示名。 |

在 Linux 演练主机验证实际运行身份，并记录 systemd 沙箱分析结果。

```sh
bash /opt/amt-console/current/tools/ops/security-check.sh --systemd
```

若部署点有固定的客户端地址和设备地址，可在服务 drop-in 设 `IPAddressDeny=any`，再用 `IPAddressAllow=` 允许回环和各个所需地址。应用的 `allowedTargets` 仍用于逐连接校验。

## 备份

先停止服务，使状态和操作记录保持一致。备份命令检查操作记录并获取同一把数据写锁。归档用原主密钥派生的密钥加密，同时校验完整性。请把原主密钥单独保存在有访问保护的存储中，恢复时需要同一把密钥。

```sh
sudo systemctl stop amt-console.service
sudo install -d -m 0700 /var/backups/amt-console
sudo /usr/bin/node /opt/amt-console/current/tools/ops/backup.mjs \
  /var/lib/amt-console "/var/backups/amt-console/$(date -u +%Y%m%dT%H%M%SZ).amtbak" \
  /etc/amt-console/master.key
sudo systemctl start amt-console.service
```

备份包括用户、设备、加密凭据、设置、主操作审计链、匿名拒绝链和独立的已认证拒绝检查点。缺少新分区的旧版归档可使用当前命令恢复。证书、主密钥与服务配置单独保存。恢复后所有用户重新登录。

已认证拒绝按账号、来源和类别在一分钟窗口内合并，溢出计数仍归原账号。检查点最多 4 MiB，最多保留最近记录过拒绝的 128 个账号，每个账号的归档记录最多 8 KiB。正常停止服务时会保存当前窗口，重启后同一窗口可以继续累计。进程异常退出时，最近一次检查点写入后的聚合可能丢失。

## 恢复

先恢复 root 管理的服务配置和原主密钥，再恢复到一个尚不存在的数据目录。命令通过认证后校验操作记录，并发布新目录。下例使用 root 执行，演练时可用临时目录和同样的三个参数。

```sh
sudo /usr/bin/node /opt/amt-console/current/tools/ops/restore.mjs \
  <备份文件> /var/lib/amt-console-restored /etc/amt-console/master.key
sudo chown -R amt-console:amt-console /var/lib/amt-console-restored
```

准备好后停止服务并交换目录。将原目录保留到重新登录、设备清单和连接测试都通过。

```sh
sudo systemctl stop amt-console.service
sudo mv -T /var/lib/amt-console /var/lib/amt-console-before-restore
sudo mv -T /var/lib/amt-console-restored /var/lib/amt-console
sudo systemctl start amt-console.service
```

遇到恢复后的问题时先停止服务，将恢复后的目录留存到其他位置，再把原目录移回 `/var/lib/amt-console` 并启动服务。
