# Operations scripts

Deployment, backup and recovery for the `amt-console` systemd service. The full guide is in
[docs/deployment.md](../../docs/deployment.md) ([中文](../../docs/zh-CN/deployment.md)).

| Script | Purpose |
|---|---|
| `deploy.sh` | Build a release and install it locally (`--local <dir>`) or on a Debian host over SSH (`--host <host> --identity <key>`) |
| `install-release.sh` | Runs on the target: creates the service account, unpacks the release, switches `current`, rolls back on failure |
| `amt-console.service` | Hardened systemd unit |
| `health.mjs` | Start-up health probe used by the unit |
| `backup.mjs`, `restore.mjs`, `archive.mjs` | Encrypted backup and restore of the data directory |
| `security-check.sh` | Backend test suite plus browser checks; `--systemd` also reports the sandbox score on an installed host |
