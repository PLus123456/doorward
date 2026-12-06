# Deployment and operations

[中文](zh-CN/deployment.md)

This guide covers installing Doorward on a Debian server with systemd, setting up HTTPS, creating the first admin, and day-to-day operation: recovery, backup, restore and upgrades. It also shows how to try Doorward on your own machine with a simulated Intel® AMT device.

**Contents**

1. [Overview](#1-overview)
2. [Requirements](#2-requirements)
3. [Try it locally](#3-try-it-locally)
4. [Choose an HTTPS mode](#4-choose-an-https-mode)
5. [Prepare the server](#5-prepare-the-server)
6. [Configuration reference](#6-configuration-reference)
7. [Deploy](#7-deploy)
8. [Create the first admin](#8-create-the-first-admin)
9. [Recovery commands](#9-recovery-commands)
10. [Check the installation](#10-check-the-installation)
11. [Backup](#11-backup)
12. [Restore](#12-restore)
13. [Upgrade](#13-upgrade)
14. [Hardening](#14-hardening)

## 1. Overview

On the server, Doorward runs as the systemd service `amt-console`. The system user, the paths and the environment variable use the same name:

| Item | Location |
|---|---|
| Service unit | `/etc/systemd/system/amt-console.service` |
| System user and group | `amt-console`, without a login shell |
| Config file | `/etc/amt-console/config.json`, passed in `AMT_CONSOLE_CONFIG` |
| Master key | `/etc/amt-console/master.key` |
| Releases | `/opt/amt-console/releases/`; the active one is linked as `/opt/amt-console/current` |
| Data: users, devices, encrypted credentials, audit log | `/var/lib/amt-console`, mode 0700 |
| Logs | The systemd journal: `journalctl -u amt-console.service` |

The server listens on port 3010 unless configured otherwise. The unit file is `tools/ops/amt-console.service` in the repository, and the deploy script installs it. It runs the service in a hardened sandbox; see S32 in the [security model](security.md).

## 2. Requirements

| Machine | Requirements |
|---|---|
| Server | Debian 13 with systemd. Node.js 20.19.2 or later at `/usr/bin/node`; Debian 13's `nodejs` package provides it. SSH login as root with a key, for the deploy script. Network access to the AMT ports of each managed device: 16992 and 16994, or 16993 and 16995 with TLS. |
| Build machine (Linux or macOS) | Node.js 20.19.2 or later with npm, bash, tar and ssh, and a checkout of the repository. |

## 3. Try it locally

The demo runs Doorward on loopback with a simulated AMT device, so nothing touches real hardware. You need Node.js 20.19.2 or later with npm. Run these commands from the repository root:

```sh
(cd server && npm ci --ignore-scripts && npm run build)   # npm run build compiles the legacy console
(cd app && npm ci && npm run build)
node tools/demo.mjs
```

- Open http://127.0.0.1:3010. Use exactly this address: `localhost` is refused because the `Host` header must match the configured origin. To use another port, set `AMT_DEMO_PORT`.
- On its first run, the demo writes a generated account to `config/demo.local.json` (mode 0600) and reuses it later. Sign in with the `username` and `password` from that file.
- TOTP is required by default, so the first login asks you to set up an authenticator app.
- The device list contains one simulated workstation at 192.0.2.10. Its WS-Man and redirection services run on local Unix sockets.
- Data lives in a temporary directory that is deleted when you stop the demo with Ctrl+C. Every run starts empty, so you set up TOTP again each time.
- The demo uses plain HTTP on loopback, and the UI shows its plain-HTTP warning.
- The SDK demo page is at `/sdk/demo/`. It is served only in demo mode. If `app/dist` has not been built, the start page links to it.

## 4. Choose an HTTPS mode

Doorward needs HTTPS. Choose one of two modes:

| | Direct TLS | Reverse proxy |
|---|---|---|
| TLS ends at | Doorward (`tls.certFile`, `tls.keyFile`) | A proxy on the same server, such as nginx |
| `host` | The IP address clients connect to, or `0.0.0.0` | `127.0.0.1` or `::1` |
| `trustProxy` | Not set | `true` |
| `port` | Above 1023. The unit grants no capabilities, so the service cannot bind lower ports. | Any free port. Only the proxy connects to it. |
| Client address used for rate limiting | The TCP peer | `X-Forwarded-For`, as written by the proxy |

`tls` and `trustProxy` cannot be combined. In both modes, `origin` must be the exact URL that browsers use, because requests with a different `Host` header are refused.

### Direct TLS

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
  "allowedTargets": [
    { "address": "192.0.2.10", "ports": [16992, 16994] },
    { "address": "198.51.100.0/28", "ports": [16992, 16994] }
  ]
}
```

- Use absolute paths. The `amt-console` user must be able to read both TLS files; see [Self-signed certificate](#self-signed-certificate).
- At start, systemd runs a check that requests `/healthz` with this configuration and compares the served certificate with `tls.certFile`.

### Reverse proxy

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

Requirements for the proxy:

- It runs on the same server and connects to `127.0.0.1:3010`. Doorward accepts proxied requests only from loopback.
- It keeps the client's `Host` header.
- It sends exactly one `X-Forwarded-Proto: https` header.
- It **overwrites** `X-Forwarded-For` with the single client IP it sees. If the header is missing, holds several addresses or is invalid, all such requests count as one source for login rate limiting, and a single person guessing passwords would lock everyone out.
- It forwards WebSocket upgrades.

Example for nginx:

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
        # Streams can stay quiet for a long time.
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
```

### Plain HTTP

Without `tls` or `trustProxy`, the server starts only with `"allowHttp": true`. Use this for local tests only. Passwords and remote screens then cross the network unencrypted, cookies lose the `Secure` flag and the `__Host-` prefix, and the UI shows a permanent warning.

## 5. Prepare the server

### Node.js

```sh
sudo apt install nodejs
node --version
```

The version must be 20.19.2 or later.

### Master key

The master key encrypts the stored credentials and keys the audit chain. Data can only be opened with the key it was created with. Create the key once, before the first start:

```sh
sudo install -d -m 0755 /etc/amt-console
sudo sh -c '
    test ! -e /var/lib/amt-console || exit 1
    umask 077
    set -C
    head -c 32 /dev/urandom > /etc/amt-console/master.key
'
```

- The script stops if a data directory already exists, and `set -C` keeps it from overwriting an existing key.
- The key must belong to root, be exactly 32 bytes long and have mode 0600 or 0400. systemd hands it to the service as a credential (`LoadCredential=`), so the service user never reads the file directly.
- Backups do not include the key. Keep a copy in separate, protected storage, because a restore needs the same key.

### Service account

The deploy script creates the `amt-console` user and group. Create them yourself only if a file must be readable by that group before the first deploy, for example a TLS key or a config file that contains a webhook token. Use the same settings as the script:

```sh
sudo groupadd --system amt-console
sudo useradd --system --gid amt-console --home-dir /var/lib/amt-console \
    --no-create-home --shell /usr/sbin/nologin amt-console
```

### Self-signed certificate

For direct TLS without your own CA, create an EC P-256 certificate for the address that clients use. Keep the validity at 825 days or less, since Apple platforms reject server certificates that are valid for longer.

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

- If clients use a host name, add it to the SAN, for example `subjectAltName=IP:192.0.2.20,DNS:amt.example.test`.
- Browsers warn about the certificate until you install `tls.crt` as trusted on each client.

### Config file

Write `/etc/amt-console/config.json` based on one of the examples above. `config/production.example.json` in the repository is another starting point. The deploy script refuses to install unless:

- the directory and the file belong to root and are not writable by group or others;
- the `amt-console` user can read the file.

Use mode 0644 when the file holds no secrets. If `webhookUrl` contains a token, use owner `root:amt-console` and mode 0640.

```sh
sudo install -m 0644 -o root -g root config.json /etc/amt-console/config.json
```

## 6. Configuration reference

| Field | Default | Meaning and constraints |
|---|---|---|
| `host` | `127.0.0.1` | Listen address. Must be an IP address. With `trustProxy`, only `127.0.0.1` or `::1`. |
| `port` | `3010` | Listen port, 0–65535. The provided unit cannot bind ports below 1024. |
| `origin` | Built from the scheme, `host` and `port` | The URL browsers use, for example `https://amt.example.test`. The scheme is `https` with `tls` or `trustProxy`, otherwise `http`. No path and no user info. The `Host` header of every request must match it. Set it whenever `host` is `0.0.0.0`, a loopback address behind a proxy, or not what clients type. |
| `tls.certFile`, `tls.keyFile` | Not set | Absolute paths of the PEM certificate and private key. Turns on direct TLS. Cannot be combined with `trustProxy`. |
| `trustProxy` | `false` | Run behind a reverse proxy on the same server. Needs a loopback `host`. Client addresses come from `X-Forwarded-For`. |
| `allowHttp` | `false` | Allow plain HTTP. Required when neither `tls` nor `trustProxy` is set. For local tests only. |
| `dataDir` | Required | Absolute path of the data directory, mode 0700. Use `/var/lib/amt-console` with the provided unit. |
| `keyFile` | Required | Absolute path of the master key, outside `dataDir`. Under systemd, the service reads the key from its `master.key` credential instead, but the field must still be set. |
| `allowedTargets` | `[]` | AMT endpoints that Doorward may connect to, as a list of `{ "address": …, "ports": […] }`. `address` is an IP address or a CIDR range. `ports` is a non-empty list. Include the WS-Man port (16992, or 16993 with TLS) and the redirection port that remote desktop, serial and IDE-R use (16994, or 16995 with TLS). With an empty list, no device can be added. |
| `allowDestructiveOperations` | `false` | Allow unprovisioning, secure erase, platform erase and similar operations. |
| `webhookUrl` | `""` | Full `http` or `https` URL of the alert webhook, including path and query. No user info, no fragment, at most 2048 characters. `""` turns the webhook off. |
| `webhookOrigin` | Not set | Older form that accepts only a site root URL. Ignored when `webhookUrl` is present. |
| `auditMaxBytes` | `33554432` (32 MiB) | Size limit of the main audit chain, 4096 to 1073741824 bytes. The oldest segments are removed first. |
| `auditRetentionDays` | `365` | How long audit records are kept, 1–3650 days. |
| `maxBodyBytes` | `65536` (64 KiB) | Request body limit, 1024 to 1048576 bytes. |
| `devicePollIntervalMs` | `30000` | How often the power state of each device is read in the background, 1000 to 3600000 ms. |
| `relay` | `{}` | Stream limits; see the next table. |
| `mode`, `localFake` | `"production"`, not set | Used only by the demo tool. Leave them out. |

Fields in `relay`. Each value is an integer of at least 1.

| Field | Default | Meaning |
|---|---|---|
| `ticketMs` | `30000` | How long a stream ticket stays valid |
| `connectTimeoutMs` | `10000` | Time allowed to open a stream; also how long a client may lag behind before its stream closes |
| `consentTimeoutMs` | `120000` | Time allowed to enter the user-consent code |
| `maxPerUser` | `4` | Concurrent streams per user |
| `maxPerDevice` | `4` | Concurrent streams per device |
| `maxPayload` | `1048576` | Largest WebSocket message in bytes, at most 4194304 |

Unknown fields are ignored. An invalid value stops the service at start, and the journal shows the reason ([section 10](#10-check-the-installation)).

The webhook destination is fixed in the config file. Admins turn the webhook on in the web settings and can send a test notification from there. Requests go only to the configured address and stop at redirects. After you change or remove `webhookUrl` and restart, the webhook stays off until an admin turns it on again.

## 7. Deploy

### Prepare the build machine

```sh
(cd server && npm ci --ignore-scripts)
(cd app && npm ci && npm run build)
```

The first command fills the local npm cache; the deploy script installs the locked server dependencies from that cache, offline. The second command builds the web app into `app/dist`, which the script packs into the release. The script also builds the legacy console.

Before the first deploy:

- add the server's SSH host key to `known_hosts`, because the script uses strict host key checking;
- make sure the SSH key works without a prompt. If it has a passphrase, load it into `ssh-agent`.

### Run the deploy

```sh
bash tools/ops/deploy.sh --host <host> --identity <ssh-private-key>
```

The script connects as `root@<host>` and then:

1. checks the config file and the master key, and creates the `amt-console` user and group if needed;
2. unpacks the release into a new directory under `/opt/amt-console/releases/`;
3. installs the unit file and switches `/opt/amt-console/current` to the new release in one atomic step;
4. restarts and enables `amt-console.service`.

If the service fails to start, the script restores the previous release and unit file, and starts the previous version again if it was running. systemd counts the start as failed if `/healthz` does not answer within 15 seconds.

On the first deploy, the service starts without any users. Create the first admin next.

### Rehearse locally

```sh
exercise_dir=$(mktemp -d)
bash tools/ops/deploy.sh --local "$exercise_dir"
bash tools/ops/security-check.sh
```

`--local` builds the same release and unpacks it into the given directory, where `current` points to it. systemd is not involved. `security-check.sh` builds the legacy console, runs the server test suite, and runs a browser CSP check when Chrome or Chromium is available. If the browser is not found, set `AMT_CHROME` to its binary. The tests use loopback addresses, temporary directories and the simulated AMT. The admin-command tests need `python3` to open a terminal.

## 8. Create the first admin

Run these commands on the server; they need root rights. The `amt_admin` function starts `tools/admin.mjs` in a temporary systemd unit as the `amt-console` user, with the master key passed as a protected credential. That way, files in the data directory keep the right owner.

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

- Replace `consoleadmin` with the username you want: 3–32 lowercase letters or digits. A display name can follow as an extra argument.
- The tool asks for the password twice, with the input hidden. The password needs at least 10 characters and must differ from the username.
- The service must be stopped, because the tool takes the data directory's write lock.
- `init` works only while no user exists.

Then open the `origin` URL and sign in. TOTP is required by default, so the first login asks you to set it up and shows the recovery codes once.

## 9. Recovery commands

Stop the service, run the command with the `amt_admin` function from [section 8](#8-create-the-first-admin), then start the service again. Commands that set a password ask for it twice in the terminal.

| Command | Effect |
|---|---|
| `amt_admin unlock <user> [source-ip]` | Clears the login failure counters tied to the account. With a source IP, only that source is unlocked, and its own per-source counter is cleared too. |
| `amt_admin reset-password <user>` | Sets a new password. Ends the account's sessions and pending logins. |
| `amt_admin reset-totp <user>` | Removes TOTP and the recovery codes. Ends the account's sessions and pending logins. If TOTP is required, the user sets it up again at the next login. |
| `amt_admin create-admin <user> [display-name]` | Creates another admin. The username must not have been used before. |

Every recovery action is written to the audit log.

## 10. Check the installation

- `systemctl status amt-console.service` shows whether the service is running.
- On the server, `bash /opt/amt-console/current/tools/ops/security-check.sh --systemd` confirms that the main process runs as `amt-console` and prints the `systemd-analyze security` report.
- To verify the audit chain, stop the service so that no write is in progress, then run:

```sh
sudo /usr/bin/node /opt/amt-console/current/tools/verify-audit.mjs --config /etc/amt-console/config.json
```

### Logs and start-up errors

The service writes one JSON object per line to the journal (`journalctl -u amt-console.service`). Runtime events include `service.start`, `service.stop`, `audit.write_failed` and `amt.auth_failed`. When a start fails, the `service.start_failed` entry carries a `reason`:

| `reason` | Meaning |
|---|---|
| `config_missing`, `config_unreadable`, `config_json`, `config_invalid` | The config file is missing, unreadable or not valid JSON, or a field is invalid. |
| `key_missing` | No master key. A new installation needs one; existing data needs its original key. |
| `key_permissions`, `key_size` | The key must have mode 0600 or 0400 (or be a systemd credential) and contain exactly 32 bytes. |
| `key_mismatch` | The data directory was created with a different master key. |
| `data_dir_mode`, `data_file_mode` | The data directory must have mode 0700, and data files 0600. |
| `lock_busy` | Another process is using the data directory, for example an admin command. |
| `audit_open` | The audit log or its checkpoints cannot be opened or verified. |
| `transport_config` | The listener cannot be created. Check the certificate, the key and the HTTPS settings. |
| `listen_busy`, `listen_address`, `listen_denied` | The port is in use, the address does not exist on this server, or binding is not permitted (for example a port below 1024). |
| `service_setup` | Device management or the stream relay could not start, for example because of an invalid `allowedTargets` entry or `relay` value. |

`/healthz` returns 503 while the audit log cannot be written.

## 11. Backup

Stop the service first, so that the state and the audit log are consistent. The backup tool verifies the audit log and takes the same write lock as the service.

```sh
sudo systemctl stop amt-console.service
sudo install -d -m 0700 /var/backups/amt-console
sudo /usr/bin/node /opt/amt-console/current/tools/ops/backup.mjs \
    /var/lib/amt-console "/var/backups/amt-console/$(date -u +%Y%m%dT%H%M%SZ).amtbak" \
    /etc/amt-console/master.key
sudo systemctl start amt-console.service
```

- The archive is encrypted and integrity-protected with a key derived from the master key. A restore needs the same master key.
- It contains users, devices, encrypted credentials, settings, the main audit chain, the anonymous refusal chain and the checkpoint of signed-in users' refusals.
- It does not contain the master key, certificates or the service config. Back those up separately.
- Sessions are not kept. After a restore, everyone signs in again.

## 12. Restore

First restore the service config and the original master key. Then restore the archive into a directory that does not exist yet. The tool authenticates the archive, verifies the audit log and only then creates the directory.

```sh
sudo /usr/bin/node /opt/amt-console/current/tools/ops/restore.mjs \
    <backup-file> /var/lib/amt-console-restored /etc/amt-console/master.key
sudo chown -R amt-console:amt-console /var/lib/amt-console-restored
```

When you are ready, stop the service and swap the directories:

```sh
sudo systemctl stop amt-console.service
sudo mv -T /var/lib/amt-console /var/lib/amt-console-before-restore
sudo mv -T /var/lib/amt-console-restored /var/lib/amt-console
sudo systemctl start amt-console.service
```

Keep the old directory until signing in, the device list and a connection test all work. If something is wrong, stop the service, move the restored directory aside, move the old directory back to `/var/lib/amt-console` and start the service.

To rehearse a restore, use temporary directories with the same three arguments.

## 13. Upgrade

1. Make a backup as described in [section 11](#11-backup), separately from the upgrade.
2. On the build machine, update the checkout and run `(cd server && npm ci --ignore-scripts)` and `(cd app && npm ci && npm run build)` again.
3. Run `bash tools/ops/deploy.sh --host <host> --identity <ssh-private-key>`.

Each release goes into its own directory, and a failed start brings back the previous release and unit file. Old releases stay in `/opt/amt-console/releases/`. Delete the ones you no longer need, but never the one that `current` points to.

## 14. Hardening

### IP allow-list

If the addresses of clients and devices are fixed, a systemd drop-in can restrict the service to them. `allowedTargets` is still checked for every connection.

```ini
# /etc/systemd/system/amt-console.service.d/ip-allow.conf
[Service]
IPAddressDeny=any
IPAddressAllow=localhost
# Clients and the listen address (direct TLS only)
IPAddressAllow=192.0.2.0/24
# AMT devices
IPAddressAllow=198.51.100.10 198.51.100.11
```

```sh
sudo systemctl daemon-reload
sudo systemctl restart amt-console.service
```

- Keep `localhost`. A reverse proxy connects over loopback, and so does the start check unless `host` is a specific address.
- In direct TLS mode with a specific `host`, allow that address too, because the start check connects to it.
- If you use the webhook, allow its address as well.
- Drop-ins survive upgrades. The deploy script replaces only the main unit file.

### Retire the original MeshCommander relay

If the original MeshCommander server runs on your network, stop it once Doorward is live. Its open relay (`/webrelay.ashx`) connects to any host and port, which defeats the allow-list.
