# Security model

[中文](zh-CN/security.md)

Doorward stores the Intel® AMT credentials of every managed machine. With them, anyone can watch the screen down to the BIOS, type on the keyboard, cut power and change boot options. This page describes what Doorward protects and from whom, the requirements it implements, the role matrix, and the checks to run before deploying a release.

**Contents**

1. [Assets and adversaries](#1-assets-and-adversaries)
2. [Requirements](#2-requirements)
3. [Role matrix](#3-role-matrix)
4. [Verification checklist](#4-verification-checklist)

## 1. Assets and adversaries

### What is protected

- AMT usernames and passwords. These matter most.
- Login sessions, user passwords and TOTP secrets.
- The audit log, so that it stays possible to find out who did what.
- Other services on the Doorward host and on the network. The relay must not become a tool to attack them or to scan the network.

### Adversaries

| Adversary | Typical methods |
|---|---|
| Any device on the LAN, including compromised cameras or smart plugs | Calling the API directly, sniffing traffic, guessing passwords |
| A malicious web page in a user's browser | CSRF, cross-site WebSocket hijacking, DNS rebinding |
| Someone with a stolen session cookie or password | Impersonating the user |
| A low-privilege account | Calling endpoints beyond its role, bypassing the UI |
| Internet scanners and credential stuffing, if the console is ever reachable from outside | Mass password guessing, known exploits |
| Someone with a backup file or a disk copy | Reading credentials offline |

### Out of scope

Root compromise of the Doorward host, vulnerabilities in the AMT firmware itself, and attackers with physical access to the machines.

## 2. Requirements

Each requirement states the rule. Where it helps, it also says how the current release meets it.

### Authentication

**S1. No default account.** There is no default user and no default password. The first admin is created with a command on the server. The password is typed in the terminal and is not echoed.

**S2. Password storage.** User passwords are stored only as scrypt hashes (N = 2^15, r = 8, p = 3, 16-byte random salt, 32-byte output) and compared in constant time. A password needs at least 10 characters and must differ from the username.

**S3. Two-factor authentication.** TOTP (RFC 6238: SHA-1, 6 digits, 30-second steps, one step of tolerance either way) with one-time recovery codes. Recovery codes are stored only as hashes. TOTP secrets are stored encrypted. A code cannot be used twice. `requireTotp` is on by default.

**S4. Login rate limiting.** Failures are counted per account and source address, and separately per source address. By default, 5 consecutive failures lock for 15 minutes (configurable). Failures and lockouts go into the audit log. Responses do not reveal whether a username exists.

- Failures from one source must not lock the account for other sources. Otherwise anyone who knows the only admin's username could keep that admin out.
- When the failure table is full (8192 entries), logins are refused. They are never let through uncounted.
- Behind a reverse proxy, the only trusted client address is the one the proxy writes into `X-Forwarded-For`. When no trustworthy address is available, all such requests count as a single source. The proxy must therefore overwrite `X-Forwarded-For` ([deployment guide](deployment.md#reverse-proxy)).

**S5. Local recovery.** Root on the server can unlock an account, reset its password, reset its TOTP, and create another admin when users already exist. Passwords are typed in the terminal. An admin who loses their authenticator does not force anyone to edit data files by hand.

**S6. Sessions.** The session token is 256 random bits, and the server stores only its SHA-256 hash. The cookie is HttpOnly and SameSite=Strict; over HTTPS it is also Secure and uses the `__Host-` prefix. Every login issues a new token. Sessions expire after 30 minutes without activity and 12 hours in total (both configurable). Changing the password, resetting TOTP or disabling the account ends all of that user's sessions at once. Users can see and end their own sessions.

- Activity means a login, a non-GET request, an activity report from the client (`POST /api/session/touch`, sent at most once per minute while the user types or moves the mouse), or a mounted IDE-R image, because OS installations take a long time. Periodic GET requests from an open page do not count; otherwise an open browser tab would never expire.
- When a session idles out, its open streams close with it. Until then, a stream is never cut just because data flows without any HTTP requests.
- An unused temporary password expires after 72 hours.

**S7. CSRF.** Every non-GET request needs the CSRF token and a matching `Origin` (or `Sec-Fetch-Site: same-origin`). CORS is not enabled.

**S8. Recent authentication for sensitive changes.** User management, creating, updating or deleting devices (including their credentials), changing settings, and disabling TOTP need an authentication within the last 5 minutes, either the login itself or `POST /api/account/reauth`. Otherwise the server returns `reauth_required`, and the UI asks for the password and a code in a dialog instead of signing the user out.

### Authorization

**S9. Roles on the server.** There are three roles, checked by the server (matrix in [section 3](#3-role-matrix)). Hiding a button in the UI is not a control.

**S10. No generic channel to AMT.** The server sends the status, power, hardware and log requests to AMT; the browser only receives results. Only the remote desktop, serial and IDE-R streams are relayed end to end. Raw WS-Man access exists only in the admin-only legacy console.

**S11. Relay by device id.** Streams are set up by device id. The server never accepts a host or port from the client. The relay of the original MeshCommander (`/webrelay.ashx?host=…&port=…`) is not included.

**S12. Target allow-list in two layers.**

1. `allowedTargets` in the config file lists addresses or CIDR ranges, each with a set of ports. Only root can write the file. The service only reads it, and the web UI cannot change it.
2. A device added or edited in the UI must fall inside the allow-list. The check runs again before every connection.

In addition, only IP addresses are accepted, so DNS rebinding cannot redirect a device. Loopback, link-local, multicast and reserved addresses, the Doorward host's own addresses, and IPv6 ranges that map to IPv4 are always refused.

**S13. WebSocket upgrades.** Every upgrade checks the session, an `Origin` equal to the site's, the role and the device. It also needs a single-use ticket that is valid for 30 seconds and bound to the user, the session, the device, the stream kind and the origin.

**S14. Destructive AMT operations are blocked by default.** Unprovisioning, remote secure erase, platform erase and similar boot options are refused unless the config file sets `allowDestructiveOperations`. Before powering on or resetting a device, the server also refuses if such a boot option is already pending on it.

### Credentials

**S15. Encrypted AMT passwords.** AMT passwords are encrypted with AES-256-GCM, with a random nonce per record and the device id as associated data. The master key is kept apart from the data: a separate file outside the data directory (mode 0600 or 0400) that systemd hands to the service as a credential. It is not part of backups.

**S16. Write-only.** No endpoint returns a stored AMT password.

**S17. No secrets in output.** Plaintext passwords, the master key, session tokens and TOTP secrets never appear in API responses, logs or error messages. There are three one-time exceptions. Each appears in exactly one response and can never be read again:

- the temporary password returned when a user is created or reset;
- the secret and QR code returned by `totp/setup`;
- the recovery codes returned by `totp/enable`.

**S18. No real credentials in development.** Tests and the demo use a simulated AMT and generated throwaway credentials.

| Secret | Stored as |
|---|---|
| User password | scrypt hash |
| TOTP secret | AES-256-GCM, bound to the user id |
| Recovery codes | SHA-256 hashes |
| Session token | SHA-256 hash (only the cookie holds the token) |
| AMT password | AES-256-GCM, bound to the device id |
| Master key | 32-byte file outside the data directory, not in backups |
| Backup archive | AES-256-GCM with a key derived from the master key (HKDF-SHA256) |
| Audit chain | HMAC-SHA256 with keys derived from the master key |

### Audit log

**S19. Append-only log.** The log records at least: login success, failure and lockout, and logout; the start and end of every stream (who, which device, how long, how many bytes); power actions with their results; changes to devices, users and settings; refused requests. Every record has a time, a user and a source address.

- A record shows who did what to which object, and what changed. Failed logins and lockouts name the account when it exists; unknown usernames are not stored verbatim. Device and settings changes list the changed fields with old and new values. Password fields only show that they changed.
- Every write an admin makes in the legacy console gets its own record with the device, object and method. Power, AMT account and network changes made there are not hidden behind one record for the whole legacy console session.

**S20. Which refusals are logged.** Only security-relevant ones: missing permission (403), CSRF or origin failures, addresses outside the allow-list, refused stream upgrades, lockouts, and access to protected endpoints without login. Not logged: 404s for static files, form validation errors (422), and the session probe of the login page. Each record names the route without parameters (for example `POST /api/devices/:id/power`) and, for signed-in users, who made the request.

**S21. Flood resistance.** Unauthenticated clients cannot flood the audit log. Their refused requests are merged per source address and type, one record per minute with a count, and kept in a separate partition with its own size limit. When that partition is full, it only displaces its own records, never those of signed-in users.

**S22. Normal and failed stream ends are distinct.** `session.end` has `ok: false` only when the stream really failed. A user disconnecting, leaving the page, an admin kick and a timeout are normal ends. `details.reason` says which one it was.

**S23. Tamper evidence.** Each record carries the hash of the previous one, forming an HMAC-SHA256 chain. `tools/verify-audit.mjs` checks the chain.

**S24. Retention and size limits.** Both are configurable (`auditRetentionDays`, `auditMaxBytes`), so the log cannot fill the disk.

- The anonymous partition is limited to 1 MiB and 7 days.
- Refusals of signed-in users are merged per account, source and type within one-minute windows. Their checkpoint keeps at most 128 accounts, 8 KiB of history per account and 4 MiB in total. A clean stop saves the current window. After a crash, merged counts since the last checkpoint may be lost.

**S25. Alert webhook (optional).** Alerts for events such as lockouts, logins from unfamiliar addresses and power actions may go to a webhook. The destination can only be set in the server config, and admins turn it on in the settings. The current release only sends a test notification.

### Transport and web

**S26. HTTPS.** Two modes are supported: Doorward loads its own certificate and key, or it runs behind a reverse proxy on the same host. Plain HTTP works only when the config explicitly allows it, and the UI then shows a permanent warning. HSTS is sent over HTTPS.

**S27. Response headers.** The web app uses a strict CSP (`default-src 'self'`, no inline scripts). `/legacy/` has its own, less strict CSP and is reachable only by admins. Pages and API responses also carry `frame-ancestors 'self'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a restrictive `Permissions-Policy`.

**S28. Limits.** Request bodies have a size limit. WebSocket messages are limited to 1 MiB by default. Concurrent streams are limited per user and per device (4 each by default). Slow connections and clients that fall behind are timed out.

**S29. Few disk writes per request.** Ordinary requests do not write to disk synchronously and do not read whole files. Session activity is kept in memory and saved at most once per minute. Audit queries use an in-memory index and do not re-read and re-verify every segment. Refused requests are not written to disk one by one (see S21). The host may be a small machine with limited flash endurance, and the remote desktop relay runs in the same process, so it must not stall on these requests.

**S30. Gentle on AMT.** Background polling only reads the power state, which takes one or two requests. The full overview is read only when someone opens the device. When AMT rejects the stored credentials, automatic retries stop until someone changes the credentials or clicks *Test connection*; the server never retries a wrong password every 30 seconds. A single WS-Man request has a timeout of at least 15 seconds, and one timed-out request does not close the whole legacy console connection. A stream that is only quiet (no new frames, no serial output, no clicks in the legacy console) is not treated as timed out.

### Operations

**S31. Clear start-up errors and operational logs.** A failed start writes its reason to the system journal, without keys or passwords. Important runtime events are logged as well: start, stop, audit write failures and rejected AMT credentials. A stale write lock left by a crash or power loss does not block the next start, even if its process id has been reused. `/healthz` does not report healthy while the audit log cannot be written. The SDK demo page (`/sdk/demo/`) exists only in demo mode.

**S32. Dedicated account and systemd hardening.** The service runs as a dedicated system user without a login shell. The unit sets `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `RestrictAddressFamilies` and an empty `CapabilityBoundingSet`. The data directory is the only writable path. `IPAddressAllow=` and `IPAddressDeny=` can add another layer ([deployment guide](deployment.md#ip-allow-list)).

**S33. Few, pinned dependencies.** The server keeps its runtime dependencies few and pinned to exact versions in a lockfile. `npm audit` must report no high-severity issues. Nothing is installed at runtime. The original MeshCommander server ran `npm install` on every start; that is removed.

**S34. Backup and restore.** Each is a single command. The restore procedure is documented; rehearse it at least once.

**S35. No sensitive fields in logs.** Log entries never contain passwords, keys, tokens or codes.

## 3. Role matrix

| Capability | viewer | operator | admin |
|---|:-:|:-:|:-:|
| View the device list, overview, hardware and AMT logs | ✓ | ✓ | ✓ |
| Remote desktop, serial terminal, IDE-R | | ✓ | ✓ |
| Power actions | | ✓ | ✓ |
| Legacy console (can change the AMT configuration) | | | ✓ |
| Add, edit and delete devices; change device credentials | | | ✓ |
| User management and system settings | | | ✓ |
| View the audit log | own records | own records | all |
| Disconnect other users' streams | | | ✓ |

## 4. Verification checklist

Run these checks against the simulated AMT before deploying a release (see [Try it locally](deployment.md#3-try-it-locally)). `tools/ops/security-check.sh` runs the automated test suite and a browser CSP check. On the target host, `security-check.sh --systemd` covers item 15.

1. Without login, every `/api/` endpoint, all page data and every WebSocket upgrade are refused.
2. A POST and a WebSocket upgrade with a foreign `Origin` are refused and appear in the audit log.
3. A non-GET request without the CSRF token is refused.
4. After the maximum number of wrong passwords, the account is locked. During the lockout, even the correct password fails. The audit log shows the lockout.
5. After login, the cookie attributes match S6, and the session token differs from the one before login.
6. A viewer calling the power endpoint or opening a stream directly is refused. An operator requesting `/legacy/`, the user endpoints or device create, update and delete is refused.
7. Adding a device with `127.0.0.1`, the Doorward host's own address, or an address outside the allow-list is refused. Moving an existing device outside the allow-list is refused.
8. A forged relay request with old-style `host` and `port` parameters has no effect.
9. The data files do not contain the simulated AMT's plaintext password. The logs contain no passwords, session tokens or TOTP secrets.
10. After a password change, old sessions stop working at once.
11. Using the same TOTP code a second time is refused.
12. After one audit record is tampered with, `tools/verify-audit.mjs` reports it.
13. Unprovisioning and secure-erase operations are blocked by default.
14. The response headers match S27, and the web app causes no CSP violation reports in the browser console.
15. The service runs as the dedicated user. Record the `systemd-analyze security` result.
16. A backup restored into another directory works: users can sign in, the devices are there, and the stored credentials work against the simulated AMT.
17. 1000 requests without login, half to protected endpoints and half to paths that do not exist, add fewer than 10 audit records. No earlier records of signed-in users are lost.
18. When the user clicks *Disconnect* to end a remote desktop, a serial terminal and a legacy console session, all three `session.end` records have `ok: true`.
19. More than 5 minutes after login, user management, changing settings, adding a device and deleting a device all return `reauth_required`. After `reauth`, the same request succeeds.
20. With only periodic GET polling and no activity reports, the session expires when the idle time is up. With an image mounted, it does not expire. With a remote desktop open, no HTTP requests, but regular activity reports, the stream stays up.
21. Source A locks an account with wrong passwords; source B can still sign in to that account with the correct password. Once the failure table is full, logins are refused, not let through.
22. A legacy console and a serial terminal connected to the simulated AMT and left idle for 10 minutes are still connected.
23. When the simulated AMT starts rejecting the stored password, the server stops retrying every 30 seconds. It tries again only after *Test connection* is clicked in the UI.
24. One minute of requests, one authenticated GET per second, causes fewer than 10 file writes in the data directory.
25. One power command and one AMT settings change made in the legacy console each produce an audit record that names the object and method.
26. The local recovery commands unlock a locked account and reset its TOTP, after which the user can sign in.
