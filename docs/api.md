# API reference

[中文](zh-CN/api.md)

This page describes the HTTP API between the Doorward web app and its server, and the browser SDK that carries the Intel® AMT remote desktop, serial-over-LAN and IDE-R streams. Types are defined in [`contract/contract.ts`](../contract/contract.ts). This page covers paths, roles, error codes and the rules around them.

**Contents**

1. [Conventions](#1-conventions)
2. [Authentication, session and account](#2-authentication-session-and-account)
3. [Devices](#3-devices)
4. [Power actions](#4-power-actions)
5. [Streams and the browser SDK](#5-streams-and-the-browser-sdk)
6. [Audit log and active sessions](#6-audit-log-and-active-sessions)
7. [Users](#7-users)
8. [Settings and system information](#8-settings-and-system-information)
9. [Legacy console](#9-legacy-console)
10. [Error codes](#10-error-codes)

## 1. Conventions

### Requests

- All endpoints are under `/api/`. Request and response bodies are JSON in UTF-8. Send `Content-Type: application/json` with every body.
- Bodies larger than `maxBodyBytes` (64 KiB by default) get 413. Bodies that are not JSON get 415. Both use the error code `validation`.
- Times are ISO 8601 strings in UTC (`ISODate`).
- CORS is not enabled. Only pages from the same origin can use the API.
- Fields meant for display (`message`, `summary`, `KV.label`, `CloseInfo.message`) contain human-readable text, currently in Simplified Chinese. Do not parse them.
- `GET /healthz` sits outside `/api/` and needs no login. It returns 200 `{ "ok": true }`, or 503 `{ "ok": false }` while the audit log cannot be written.

### Session, CSRF and origin checks

- A successful login sets an HttpOnly session cookie: `__Host-amt_session` over HTTPS, `amt_session` over plain HTTP. Clients do not read, write or store it, and do not keep credentials in `localStorage`.
- Every request other than GET and HEAD needs the header `X-CSRF-Token` with the value of `SessionInfo.csrfToken`. `POST /api/auth/login` and `POST /api/auth/totp` are exempt because no session exists yet.
- Every request other than GET and HEAD, including login, must also pass an origin check. If `Origin` is present, it must equal the configured `origin`. Without `Origin`, `Sec-Fetch-Site` must be `same-origin`. `Sec-Fetch-Site: cross-site` is always refused. Failures return 403 `csrf`. Non-browser clients must send a matching `Origin` header.
- The `Host` header of every request must match the configured `origin`. This blocks DNS rebinding. A mismatch returns 403 `forbidden`.

### Errors

Every non-2xx response has an `ApiError` body:

```json
{ "error": "locked", "message": "…", "retryAfterSec": 840 }
```

- `error` is a stable code from [Error codes](#10-error-codes). `message` is display text.
- 429 responses include `retryAfterSec` and a `Retry-After` header. 422 responses may include `fields`, which maps field names to reasons.
- Clients handle four cases generically and show `message` for everything else:

| Response | Client action |
|---|---|
| 401 `unauthenticated` | Go to the login page. |
| 403 `setup_required` | Go to first-time setup (change the password or enroll TOTP). |
| 403 `reauth_required` | Ask for password and code, call `POST /api/account/reauth`, then repeat the request. |
| 429 | Show `message` and count down `retryAfterSec`. |

### Roles and other notation

- *any*: any signed-in user. *operator+*: operator or admin. *admin*: admin only.
- *re-auth*: the endpoint also needs an authentication within the last 5 minutes ([section 2](#re-authentication)).
- The server checks roles on every request. Hiding a button in the UI is cosmetic.
- Endpoints with `page` and `pageSize` return `Page<T>`. `page` starts at 1. `pageSize` defaults to 15, maximum 100.

### Polling

The server does not push updates. Recommended client polling: the device list every 10 s, an open device every 5 s, and every 2 s for 30 s after a power action. Pause while the page is hidden, except during those 30 s.

## 2. Authentication, session and account

| Method and path | Role | Request | Success | Common errors |
|---|---|---|---|---|
| `POST /api/auth/login` | none | `{ username, password }` | 200 `LoginStep` | 401 `bad_credentials`, 429 `locked`, 429 `rate_limited` |
| `POST /api/auth/totp` | password step passed | `{ code }` or `{ recoveryCode }` | 200 `{ next: 'done' }` | 401 `bad_code`, 429 `locked` |
| `POST /api/auth/logout` | any | — | 204 | |
| `GET /api/session` | any | — | 200 `SessionInfo` | 401 `unauthenticated` |
| `POST /api/session/touch` | any | — | 204 | 401 `unauthenticated` |
| `POST /api/account/password` | any | `{ current, next }` | 204 | 401 `bad_credentials`, 422 `weak_password` |
| `POST /api/account/totp/setup` | any | — | 200 `TotpSetup` | 409 `not_available`, 429 `rate_limited` |
| `POST /api/account/totp/enable` | any | `{ code }` | 200 `{ recoveryCodes: string[] }` | 401 `bad_code`, 409 `not_available` |
| `POST /api/account/totp/disable` | any, re-auth | `{ password, code }` | 204 | 401 `bad_credentials`, 401 `bad_code`, 409 `totp_required` |
| `POST /api/account/reauth` | any | `{ password, code }` or `{ password, recoveryCode }` | 204 | 401 `bad_credentials`, 401 `bad_code`, 429 `locked` |
| `GET /api/account/sessions` | any | — | 200 `LoginSession[]` | |
| `DELETE /api/account/sessions/:id` | any (own sessions) | — | 204 | 404 `not_found` |

### Login

- When `login` returns `{ next: 'totp' }`, no session exists yet. The server sets a short-lived cookie for the second step. Call `totp` within 5 minutes, from the same source address.
- `bad_credentials` does not say whether the user is unknown, the password is wrong or the account is disabled.
- Wrong passwords or codes at `login`, `totp`, `reauth`, `account/password` and the TOTP endpoints all count toward the lockout (`Settings.maxLoginFailures` and `lockoutMin`).
- Logging out or deleting a session closes the streams of that session.

### First-time setup

- `Me.mustChangePassword` is true after a login with a temporary password. Temporary passwords expire after 72 hours.
- `Me.mustEnrollTotp` is true when `Settings.requireTotp` is on and the account has no TOTP yet.
- While either flag is true, every endpoint returns 403 `setup_required` except `/api/account/*`, `GET /api/session`, `POST /api/session/touch` and `POST /api/auth/logout`.
- TOTP enrollment: `totp/setup` returns the secret and a QR code. `totp/enable` with a valid code turns TOTP on and returns 10 recovery codes. The recovery codes appear only in that response.

### Password and TOTP changes

- A password needs at least 10 characters, must differ from the username and may not exceed 1024 bytes.
- Changing the password or turning TOTP on or off ends the user's other sessions and closes all of the user's streams. The current browser stays signed in with a new session cookie.
- `totp/disable` returns 409 `totp_required` while `requireTotp` is on.

### Idle timeout

- A session expires after `Settings.idleTimeoutMin` without activity. It also expires `maxSessionHours` after login (`SessionInfo.expiresAt`).
- Activity means a login, a successful non-GET request, `POST /api/session/touch`, or an IDE-R image that is mounted. Periodic GET polling does not count, so an unattended open page still expires.
- Clients call `touch` when the user types or moves the mouse, at most once per minute. Without user input they do not call it.
- When a session idles out, its streams close with `CloseInfo.reason` set to `denied`.

### Re-authentication

- These actions need an authentication within the last 5 minutes: user management, creating, updating or deleting devices (including credentials), changing settings, and disabling TOTP. A login counts, and so does a successful `reauth`.
- Otherwise they return 403 `reauth_required`. The client asks for the password and a code, calls `reauth`, then repeats the original request. The user stays signed in.

## 3. Devices

| Method and path | Role | Request | Success | Common errors |
|---|---|---|---|---|
| `GET /api/devices` | any | — | 200 `Device[]` | |
| `GET /api/devices/:id` | any | optional `?fresh=1` | 200 `DeviceDetail` | 404 `not_found` |
| `POST /api/devices` | admin, re-auth | `DeviceInput` (`amtPassword` required) | 201 `Device` | 422 `validation`, 422 `host_not_allowed`, 409 `duplicate` |
| `PATCH /api/devices/:id` | admin, re-auth | `Partial<DeviceInput>` | 200 `Device` | as above, 409 `busy` |
| `DELETE /api/devices/:id` | admin, re-auth | — | 204 | 409 `busy` |
| `POST /api/devices/:id/test` | admin | — | 200 `DeviceTestResult` | |
| `POST /api/devices/:id/power` | operator+ | `{ action: PowerAction }` | 202 `{ accepted: true }` | 409 `not_available`, 502 `device_unreachable`, 502 `amt_auth_failed` |
| `GET /api/devices/:id/hardware` | any | — | 200 `Hardware` | 502 `device_unreachable` |
| `GET /api/devices/:id/events` | any | `?page&pageSize` | 200 `Page<AmtEvent>` | 502 |
| `GET /api/devices/:id/amt-audit` | any | `?page&pageSize` | 200 `Page<AmtAuditRecord>` | 502 |

`events` and `amt-audit` read the device's own event log and audit log, not the Doorward audit log.

### `DeviceInput` fields

| Field | Rule |
|---|---|
| `name` | 1–100 characters. Unique, compared case-insensitively. |
| `note` | Up to 1000 characters. |
| `host` | An IPv4 or IPv6 address. Host names are not accepted. It must be inside the server's `allowedTargets` ([configuration](deployment.md#6-configuration-reference)). Each address can be registered once. |
| `port` | WS-Man port. Default 16992, or 16993 with `tls`. If `tls` changes and the port is still the default, the port follows. |
| `tls` | Connect to AMT over TLS. Remote desktop, serial and IDE-R then use port 16995 instead of 16994. Node.js checks the AMT certificate against its default trust store. |
| `amtUser` | 1–128 characters. |
| `amtPassword` | 1–1024 characters. Write-only: no endpoint returns it. On `PATCH`, leave it out to keep the stored password. |

### Notes

- `Device.reachable` and `Device.power` are cached results of background polling. `power.checkedAt` says when they were read. Do not treat them as the current state.
- `GET /api/devices/:id` reads the overview again when the cached copy is older than 30 seconds, or when `fresh=1` is set. If the overview cannot be read, `overview` is null and `overviewError` gives the reason. Single fields that cannot be read are null or `'unknown'`.
- `availablePowerActions` is already filtered by power state, firmware capabilities and the caller's role. Show exactly these actions and do not derive others.
- A 202 from `power` only means that AMT accepted the command. Watch `power.state` in later polls to see the result.
- `Device.activeSessions` lists the streams of all users on that device, so anyone can see who is connected before sending a power command. Non-admins see `ip: ""` for other users' streams.
- Changing `host`, `port`, `tls`, `amtUser` or `amtPassword` closes the open streams on that device. `DELETE` returns 409 `busy` while a stream or a power command is active.
- When AMT rejects the stored credentials, background polling of that device stops until an admin changes the credentials or runs `test`.
- `Hardware` is a set of label/value lists. Labels are display text.

## 4. Power actions

| `PowerAction` | Effect | Offered when the device is |
|---|---|---|
| `on` | Power on | off, hibernating or asleep |
| `off-soft` | Orderly shutdown by the operating system | on |
| `off-hard` | Cut power | on |
| `reset` | Hard reset | on |
| `cycle` | Power off, then on | on or asleep |
| `sleep` | Sleep | on |
| `hibernate` | Hibernate | on |
| `on-bios` | Power on into BIOS setup | off or hibernating |
| `reset-bios` | Reset into BIOS setup | on |
| `reset-pxe` | Reset and boot from the network | on |
| `reset-ider-cd` | Reset and boot from the mounted CD image | on, and the caller has an IDE-R image mounted on this device |
| `reset-ider-floppy` | Reset and boot from the mounted floppy image | on, and the caller has an IDE-R image mounted on this device |

- Every action also needs firmware support. The boot actions (`on-bios`, `reset-bios`, `reset-pxe`, `reset-ider-cd`, `reset-ider-floppy`) are hidden while AMT requires user consent for all redirection and no consent is active.
- Before any action other than `sleep`, `hibernate`, `off-soft` and `off-hard`, the server checks the device's boot settings. If a hazardous boot option is pending (secure erase, platform erase, configuration reset, BIOS reflash, password bypass or UEFI boot parameters), the request fails with 409 `not_available`.
- A second power command for the same device while the first is still running returns 409 `not_available`.

## 5. Streams and the browser SDK

Remote desktop (KVM), serial-over-LAN and IDE-R are long-lived streams. Doorward relays them to AMT over a WebSocket and fills in the AMT credentials itself, so the browser never sees them. All protocol details are inside the browser SDK in `sdk/`. Applications call the SDK and do not open the WebSocket themselves.

### Loading the SDK

`sdk/index.js` is a plain ES module that needs no build step. Its default export, also exported as `amtSdk`, implements `AmtSdk`. Types are in `sdk/index.d.ts`. Bundle it, or import it from `/sdk/index.js` on the Doorward origin. It must run on that origin, because it calls `/api/` with same-origin cookies.

```js
import amtSdk from '/sdk/index.js';

const desktop = amtSdk.openDesktop({ deviceId, canvas, quality: 'color64k' });
desktop.onState((state, info) => {
  if (state === 'closed') console.log(info.reason, info.message);
});
```

| Function | Returns | Notes |
|---|---|---|
| `openDesktop({ deviceId, canvas, quality?, viewOnly? })` | `DesktopSession` | The SDK captures keyboard and mouse on the canvas. Give the canvas `tabIndex=0` and do not listen for global key events. |
| `openTerminal({ deviceId, container })` | `TerminalSession` | The SDK renders the terminal into `container`. |
| `mountMedia({ deviceId, cdrom?, floppy? })` | `MediaSession` | Pass at least one `File`. The file stays in the browser; AMT reads the blocks it needs. |

### States and close reasons

A stream goes `connecting` → `connected` → `closed`. Remote desktop has one more state, `consent`: AMT requires user consent and shows a six-digit code on the remote screen. Pass the code to `submitConsentCode()`, or call `cancelConsent()`. After three wrong codes, or after 2 minutes, the stream closes. `onState` fires at once with the current state, and with a `CloseInfo` when the stream closes.

| `CloseInfo.reason` | Meaning |
|---|---|
| `user` | Closed by this user. |
| `busy` | Another user holds this function on the device, or a connection limit was reached. |
| `auth` | AMT rejected the stored credentials. |
| `unreachable` | The device cannot be reached. |
| `disabled` | The function is disabled in AMT. |
| `denied` | No permission, or the session expired. |
| `kicked` | An admin closed the stream. |
| `timeout` | Connecting or the consent step took too long, or the client fell too far behind. |
| `error` | Any other failure. |

### Key combinations

A `KeyCombo` is lowercase, joined with `+`. Modifiers: `ctrl`, `alt`, `shift`, `win`. Keys: `esc`, `tab`, `enter`, `del`, `backspace`, `up`, `down`, `left`, `right`, `f1` to `f12`, `printscreen`, or a single character. Examples: `f10`, `alt+tab`, `ctrl+alt+f1`. The SDK supports at least `esc`, `f2`, `f9`, `f10`, `f12`, `del`, `win`, `alt+tab`, `alt+f4`, `ctrl+alt+f1`, `ctrl+alt+f2` and `ctrl+alt+f7`.

### Rules

- Streams are opened by device id. The browser never supplies a host or port.
- The start and end of every stream are written to the audit log (`session.start`, `session.end` with kind, reason, duration and byte counts). Open streams are listed in `/api/active-sessions`.
- A device can have one desktop, one terminal and one media stream at a time. Each user and each device can have at most 4 streams (configurable), and the server at most 128 in total.
- A mounted image counts as activity, so the session does not idle out during a long OS installation. The absolute session limit still applies.

### Internal endpoints

The SDK uses two endpoints. Applications do not call them directly.

| Step | Request | Result |
|---|---|---|
| 1 | `POST /api/stream-tickets` with `{ deviceId, kind }`, where `kind` is `desktop`, `terminal`, `media` or `advanced` | 200 `{ ticket, expiresAt }` |
| 2 | WebSocket upgrade `GET /api/stream?ticket=<ticket>` | The stream |

- A ticket is valid for 30 seconds and works once. It is bound to the user, the session, the device, the stream kind and the origin.
- The upgrade checks the session cookie, an exact `Origin` match, the role and the device again. Operators can open `desktop`, `terminal` and `media`. `advanced` is the admin-only [legacy console](#9-legacy-console).
- Ticket errors: 403 `forbidden`, 404 `not_found`, 409 `busy`, 422 `host_not_allowed`, 429 `rate_limited` (too many unused tickets).
- Once the upgrade is accepted, failures are reported as WebSocket close codes:

| Close code | 1000 | 4401 | 4403 | 4408 | 4409 | 4410 | 4422 | 4423 | 1011 |
|---|---|---|---|---|---|---|---|---|---|
| Reason | `user` | `denied` | `auth` | `timeout` | `busy` | `disabled` | `unreachable` | `kicked` | `error` |

## 6. Audit log and active sessions

| Method and path | Role | Request | Success |
|---|---|---|---|
| `GET /api/audit` | any (admins see all records, others only their own) | `?page&pageSize&user&deviceId&type&since` | 200 `Page<AuditRecord>` |
| `GET /api/audit/export.csv` | admin | same filters | 200 `text/csv` download |
| `GET /api/active-sessions` | any (admins see all streams, others only their own) | — | 200 `ActiveSession[]` |
| `DELETE /api/active-sessions/:id` | admin, or the owner of the stream | — | 204 |

- Filters: `user` is a username. `type` is one or more `AuditType` values separated by commas. `since` is an `ISODate`. Invalid filters return 422 `validation`.
- Records older than the retention period are not returned.
- CSV columns: `id`, `time`, `user`, `ip`, `type`, `deviceId`, `deviceName`, `summary`, `ok`, `details`.
- Keys that look sensitive (passwords, tokens, codes, cookies) are removed from `details`.
- Records written by the local admin commands have `ip` set to `本机` ("this host").
- Deleting an active session closes the stream with reason `kicked`. Non-admins get 404 for streams that are not theirs.

| `AuditType` | Recorded when |
|---|---|
| `login.ok`, `login.fail`, `login.locked` | A login succeeded, failed, or was refused during a lockout. A successful `reauth` is also recorded as `login.ok`. |
| `logout` | A user signed out or ended one of their sessions. |
| `session.start`, `session.end` | A desktop, terminal, media or legacy console stream started or ended. `ok` is false only when the stream failed. `details.reason` gives the cause. |
| `power` | A power action was requested, and its result. |
| `advanced.op` | An admin made a write in the legacy console. `details` names the object and method. |
| `device.create`, `device.update`, `device.delete` | Device changes. Updates list the changed fields with old and new values. A password change only shows that it changed. |
| `user.create`, `user.update`, `user.delete` | User changes, including password and TOTP resets. |
| `account.password`, `account.totp` | A user changed their own password or TOTP. |
| `settings.update` | Settings changed, with old and new values. |
| `denied` | A security-relevant refusal: missing permission, CSRF or origin failure, an address outside the allow-list, a refused stream upgrade, or access to a protected endpoint without login. |

## 7. Users

All endpoints here are admin-only. All except `GET /api/users` also need re-auth.

| Method and path | Request | Success | Common errors |
|---|---|---|---|
| `GET /api/users` | — | 200 `User[]` | |
| `POST /api/users` | `UserInput` | 201 `{ user: User } & TempPassword` | 409 `duplicate`, 422 `validation` |
| `PATCH /api/users/:id` | `{ displayName?, role?, disabled? }` | 200 `User` | 409 `last_admin`, 409 `self_forbidden` |
| `POST /api/users/:id/reset-password` | — | 200 `TempPassword` | 409 `self_forbidden` |
| `POST /api/users/:id/reset-totp` | — | 204 | 409 `self_forbidden` |
| `DELETE /api/users/:id` | — | 204 | 409 `last_admin`, 409 `self_forbidden` |

- The first admin is not created through the API. It is created on the server with a command-line tool, and its password is typed in the terminal. There is no default account and no default password. See [Create the first admin](deployment.md#8-create-the-first-admin).
- `username`: 3–32 lowercase letters or digits. `displayName`: 1–80 characters. The usernames of deleted users cannot be reused.
- `tempPassword` appears only in that response. The user has 72 hours to sign in with it and must then choose a new password (`mustChangePassword`).
- Changing a user's role or `disabled` flag, resetting their password or TOTP, or deleting them ends that user's sessions and streams.
- You cannot change your own role or `disabled` flag, reset your own account, or delete yourself (`self_forbidden`). The last enabled admin cannot be demoted, disabled or deleted (`last_admin`).

## 8. Settings and system information

All endpoints here are admin-only.

| Method and path | Request | Success | Common errors |
|---|---|---|---|
| `GET /api/settings` | — | 200 `Settings` | |
| `PATCH /api/settings` (re-auth) | `Partial<Settings>` | 200 `Settings` | 422 `validation` |
| `POST /api/settings/test-webhook` | — | 200 `{ ok: boolean, message: string }` | |
| `GET /api/system` | — | 200 `SystemInfo` | |

| Setting | Default | Allowed values |
|---|---|---|
| `idleTimeoutMin` | 30 | 1–1440 |
| `maxSessionHours` | 12 | 0.25–168 |
| `maxLoginFailures` | 5 | integer 1–50 |
| `lockoutMin` | 15 | 1–1440 |
| `requireTotp` | `true` | boolean |
| `notifyWebhookUrl` | `""` | see below |
| `defaultDesktopQuality` | `color64k` | `color64k`, `color256`, `gray` |

- New idle and session limits apply at once. Sessions that are past the new limits end.
- Turning on `requireTotp` closes the streams of users without TOTP. They get `setup_required` until they enroll.
- The webhook destination can only be set in the server config (`webhookUrl`). The API can only turn it on or off. Send `""` to turn it off, or `"configured"` (or the configured URL) to turn it on. Any other value returns 422. While it is on, the response contains a placeholder URL (`https://configured-webhook.invalid/…`), never the real address.
- `test-webhook` posts a test message to the configured address.
- `SystemInfo.allowedTargets` lists the allowed AMT addresses with their ports, for example `"192.0.2.10:16992,16994"`. They come from the config file and cannot be changed through the API.

## 9. Legacy console

The less common AMT settings pages of the original MeshCommander are available as a legacy console, shown as *Advanced* in the web app. The server builds and hosts these pages. Only admins can open them.

```
GET /legacy/?device=<device id>&panel=<panel number>&embed=1
```

- With `embed=1`, the original top bar and menu are hidden. Only the requested panel is shown, already connected to the device. The server fills in the AMT password.
- The web app embeds this URL in an `<iframe>` and does not change its contents.
- Only the parameters `device`, `panel` and `embed` are accepted, each at most once. Other input returns 422 `validation`. An unknown device returns 404.
- The pages send their WS-Man requests through an `advanced` stream ([section 5](#internal-endpoints)). It appears in the active sessions. Each write is recorded as `advanced.op` with the object and method.
- Destructive operations (unprovisioning, secure erase, platform erase and similar boot options) are refused unless the server config sets `allowDestructiveOperations`.
- `/legacy/` has its own, less strict Content Security Policy.

| Panel | Page |
|---|---|
| 8 | Network settings |
| 11 | User accounts |
| 12 | WS-Man browser |
| 16 | Security settings |
| 17 | Internet settings |
| 18 | System Defense |
| 19 | Agent Presence |
| 20 | Script editor |
| 21 | Storage |
| 22 | Event subscriptions |
| 23 | Wake alarms |

## 10. Error codes

| `error` | HTTP | Meaning |
|---|---|---|
| `unauthenticated` | 401 | Not signed in, the session expired, or a stream ticket is invalid |
| `bad_credentials` | 401 | Wrong username or password (the response does not say which) |
| `bad_code` | 401 | Wrong TOTP code or recovery code |
| `forbidden` | 403 | Role not sufficient, or the `Host` header does not match the configured origin |
| `reauth_required` | 403 | This step needs a recent authentication; call `reauth` first |
| `csrf` | 403 | Missing CSRF token, or wrong origin |
| `setup_required` | 403 | Change the password or enroll TOTP first |
| `not_found` | 404 | No such resource or route |
| `duplicate` | 409 | The name, address or username is already in use |
| `busy` | 409 | In use by someone else, or a connection limit was reached |
| `not_available` | 409 | Not possible in the current state |
| `last_admin` | 409 | Would remove or demote the last admin |
| `self_forbidden` | 409 | Not allowed on your own account |
| `totp_required` | 409 | TOTP is mandatory on this server |
| `validation` | 422 | Invalid input; see `fields`. Also used with 400 (bad WebSocket handshake), 413 (body too large) and 415 (not JSON) |
| `weak_password` | 422 | The password does not meet the rules |
| `host_not_allowed` | 422 | The address or port is outside the configured allow-list |
| `locked` | 429 | Too many failed attempts; locked for `retryAfterSec` seconds |
| `rate_limited` | 429 | Too many requests |
| `device_unreachable` | 502 | The AMT device cannot be reached |
| `amt_auth_failed` | 502 | AMT rejected the stored credentials |
| `amt_error` | 502 | AMT returned an error |
| `internal` | 500 | Server error. Returned with 503 when the audit log cannot be written or the server is stopping |
