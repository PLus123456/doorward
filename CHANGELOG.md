# Changelog

All notable changes are listed here. The project follows [Semantic Versioning](https://semver.org/) once it
reaches 1.0; until then, minor versions may change the configuration or the API.

## 0.1.0 — first public release

- Accounts with password and TOTP, recovery codes, three roles (admin, operator, viewer), idle and absolute session
  limits, re-authentication for sensitive changes, login rate limiting and lockout, local recovery CLI.
- Device list with AMT credentials encrypted at rest (AES-256-GCM), connection test, allow-list of AMT addresses
  and ports.
- Server-side AMT management over WS-Man: power state and actions (including BIOS, PXE and IDE-R boot), overview,
  hardware inventory, AMT event and audit logs. Polling pauses when a device rejects the stored
  credentials.
- Remote desktop, serial-over-LAN and IDE-R image mounting relayed through single-use, short-lived stream tickets;
  browser SDK in `sdk/`.
- Append-only audit log with an HMAC chain, separate quotas for refused requests, offline verification and CSV
  export.
- Web interface (React) for desktop and phone, and the admin-only legacy console built from MeshCommander for
  rarely used AMT settings.
- Deployment as a hardened systemd service, encrypted backup and restore, health check and security self-test.
