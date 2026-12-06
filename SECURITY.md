# Security policy

Doorward sits in front of out-of-band management: whoever gets through it can power machines off, watch their
screens and boot them from an image. Please report weaknesses privately.

## Reporting a vulnerability

Use GitHub's private reporting: **Security → Report a vulnerability** on this repository
(<https://github.com/PLus123456/doorward/security/advisories/new>). Please include:

- the version or commit you tested,
- what an attacker needs (network position, account and role),
- steps to reproduce, ideally against the bundled simulator (`node tools/demo.mjs`),
- what you think the impact is.

Do not include real passwords, TOTP secrets or addresses from your network. You should get a first reply within a
week. Once a fix is released, the advisory is published with credit to the reporter unless you prefer otherwise.

## Supported versions

Only the latest release and the `main` branch get security fixes while the project is at 0.x.

## Scope

In scope: the server in `server/`, the browser SDK in `sdk/`, the interface in `app/`, the legacy console as
built by `tools/build-legacy.mjs`, and the deployment scripts in `tools/ops/`.

Out of scope: weaknesses in Intel AMT firmware itself, setups that ignore the deployment guide (for example
plain HTTP on an untrusted network, or a reverse proxy that does not overwrite `X-Forwarded-For`), and denial of
service that needs a valid admin account.

The security model and the list of requirements are in [docs/security.md](docs/security.md).
