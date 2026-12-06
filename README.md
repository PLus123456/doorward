<p align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt="">
</p>

<h1 align="center">Doorward</h1>

<p align="center">
  A self-hosted web gateway for Intel® AMT. Remote desktop, serial console, power and boot control
  for your machines, behind one login with two-factor authentication and an audit log.
</p>

<p align="center">
  <a href="https://github.com/PLus123456/doorward/actions/workflows/ci.yml"><img src="https://github.com/PLus123456/doorward/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-0F766E" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2020.19-0F766E" alt="Node.js 20.19 or newer">
</p>

<p align="center"><b>English</b> · <a href="README.zh-CN.md">简体中文</a></p>

![Device overview](docs/assets/screenshots/overview.png)

## Why

[MeshCommander](https://github.com/Ylianst/MeshCommander) is a capable AMT console, but its web server is a
single-user tool: whoever can reach it can relay connections to any host and port, and device passwords live in
the browser. Doorward keeps MeshCommander's AMT protocol code and puts a hardened server around it.

- **Login with two-factor authentication.** Password plus an authenticator code. Three roles (admin, operator,
  viewer). Sessions have an idle timeout and a hard limit, and sensitive changes ask for the password again.
- **Credentials stay on the server.** AMT passwords are encrypted at rest with AES-256-GCM, using a key kept
  outside the data directory, and are never sent to the browser.
- **No open relay.** The server makes the WS-Man calls (power, status, hardware, event log) itself. Only the
  remote desktop, serial-over-LAN and IDE-R streams are relayed, through single-use 30-second tickets bound to the
  user, session, device and stream type, and only to addresses on an allow-list.
- **Audit log.** Logins, power actions, connections, configuration changes and refused requests go to an
  append-only log protected by an HMAC chain. It can be verified offline and exported as CSV.
- **The features you use.** Power on, off, reset and boot options (BIOS, PXE, IDE-R), remote desktop with
  Ctrl+Alt+Del, special keys and paste, serial terminal, ISO and floppy image mounting, hardware inventory and the
  AMT event log. Rarely used AMT settings stay available as the original MeshCommander pages, for admins only.

## How it works

```mermaid
flowchart LR
  B[Browser] -- "HTTPS (login, API, streams)" --> D[Doorward]
  D -- "WS-Man 16992 / 16993" --> A[AMT devices]
  D -- "Redirection 16994 / 16995<br>desktop · serial · IDE-R" --> A
```

The browser only talks to Doorward. Every request and every stream is checked against the session, the user's
role and the device allow-list before Doorward opens a connection to the device. The [security model](docs/security.md)
lists the requirements and how they are tested.

## Screenshots

| | |
|---|---|
| ![Remote desktop](docs/assets/screenshots/desktop.png) | ![Audit log](docs/assets/screenshots/audit.png) |
| ![Sign-in](docs/assets/screenshots/login.png) | <img src="docs/assets/screenshots/mobile.png" alt="Phone layout" width="240"> |

The interface is in Simplified Chinese for now (see [Status](#status)).

## Try it locally

You need Node.js 20.19 or newer.

```bash
git clone https://github.com/PLus123456/doorward.git
cd doorward
npm --prefix server ci --ignore-scripts
npm --prefix server run build        # builds the admin-only legacy console
npm --prefix app ci
npm --prefix app run build
node tools/demo.mjs
```

Open <http://127.0.0.1:3010> (use `127.0.0.1`, not `localhost`: the origin check is strict). The demo runs a
simulated AMT device, keeps its data in a temporary directory and writes a one-time admin account to
`config/demo.local.json`. On first sign-in you set up an authenticator app, as you would in production.

To work on the interface without a backend, run the UI against built-in mock data:

```bash
cd app
VITE_MOCK=1 npm run dev
```

Sign in as `admin`, `operator` or `viewer` with the password `mock` and any six digits.

## Deploy

Doorward runs as a systemd service (named `amt-console`) on Debian or Ubuntu with Node.js 20.19 or newer. Serve
it over HTTPS, either with its own certificate or behind a reverse proxy on the same host.

1. On the server, create `/etc/amt-console/config.json` (start from
   [`config/production.example.json`](config/production.example.json)) and a 32-byte master key.
2. From a build machine, run `bash tools/ops/deploy.sh --host <server> --identity <ssh-key>`.
3. On the server, create the first admin with `tools/admin.mjs`. It asks for the password interactively.
4. Sign in, set up two-factor authentication and add your devices.

The [deployment guide](docs/deployment.md) covers configuration, certificates, upgrades, backup and restore, and
account recovery.

## Security

Read [docs/security.md](docs/security.md) for the threat model, the requirements and the verification checklist.
Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

Things to know before you deploy:

- Between Doorward and a device, the protection is whatever the device offers. Devices that only expose the
  plain ports (16992/16994) rely on AMT's HTTP digest authentication, so keep them on a trusted management
  network.
- For the TLS ports, AMT certificates are validated against trusted CAs. Pinning a self-signed AMT certificate is
  not supported yet.
- If you also run the original MeshCommander server, stop it once Doorward is in place. Its open relay bypasses
  every control described here.

## Project layout

| Path | Contents |
|---|---|
| [`server/`](server) | Node.js service: HTTP API, sessions, storage, audit log, AMT client, stream relay |
| [`sdk/`](sdk) | Browser SDK for the desktop, terminal and media streams (plain ES modules, no build step) |
| [`app/`](app) | Web interface (React 19, TypeScript, Vite) |
| [`contract/`](contract) | Shared TypeScript types for the API and the SDK |
| [`tools/`](tools) | Demo, AMT simulator, admin CLI, legacy console build, deployment and backup scripts |
| [`web/`](web) | MeshCommander sources, used to build the legacy console |
| [`design/`](design) | Design tokens |
| [`docs/`](docs) | [API](docs/api.md), [security](docs/security.md), [deployment](docs/deployment.md), [Chinese docs](docs/zh-CN/) |

## Development

```bash
npm --prefix server test             # backend tests (node:test)
npm --prefix app run typecheck
npm --prefix app test                # interface tests (Vitest)
node tools/check-app.mjs             # interface rules: tokens, storage, no external URLs, clean production build
bash tools/ops/security-check.sh     # backend suite plus browser checks in headless Chrome
```

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Status

This is an early release (0.1).

- The interface is in Simplified Chinese. An English translation is the most wanted contribution.
- The test suites run against the bundled AMT simulator. Testing on real hardware (AMT 11 and 12) is in progress.
- The alert webhook can be configured and tested, but no events send alerts yet.

## Credits and license

Doorward is built on [MeshCommander](https://github.com/Ylianst/MeshCommander) by Ylian Saint-Hilaire, Copyright
Intel Corporation, licensed under Apache-2.0. The first commit of this repository is the unmodified import; see
[UPSTREAM.md](UPSTREAM.md) and [NOTICE](NOTICE) for details and bundled third-party code.

Doorward is licensed under the [Apache License 2.0](LICENSE).

Intel, Intel AMT and Intel vPro are trademarks of Intel Corporation or its subsidiaries. Doorward is not affiliated
with or endorsed by Intel. A *doorward* is an old word for a doorkeeper.
