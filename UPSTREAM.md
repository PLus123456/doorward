# Upstream

Doorward started from [MeshCommander](https://github.com/Ylianst/MeshCommander), the Intel® AMT web console written
by Ylian Saint-Hilaire (Copyright Intel Corporation, Apache-2.0). The first commit of this repository imports it
**unchanged**, so `git diff <first commit> -- web/` shows every change made to the upstream code since.

| Part | Source | Version |
|---|---|---|
| `web/` (browser sources) | GitHub `Ylianst/MeshCommander`, branch `master` | commit `1cd156ba8740c624bfc458e45535e3da79cbc2bf` (2026-07-28) |
| `server/` at import time | npm package `meshcommander` | 0.9.5-a |

Not imported: the upstream `.git/`, `.github/` and `output/` (pre-built pages and firmware bundles) from `web/`,
the packaged single-file pages under `public/` from the npm package, and a leftover Visual Studio DLL.

## What changed

- **`server/` was replaced.** The original Node server (a static file server plus an unauthenticated
  `/webrelay.ashx` relay to any host and port) is gone. The new service in `server/` handles accounts, sessions,
  encrypted device credentials, the audit log, server-side WS-Man calls and the ticketed stream relay.
- **`web/` is kept as the source of the legacy console.** `tools/build-legacy.mjs` compiles the
  `###BEGIN###{Feature}` blocks of `web/index.html` into the admin-only "advanced" pages served under `/legacy/`.
  Four upstream files were modified: `index.html`, `amt-0.2.0.js`, `amt-script-0.2.0.js` and `common-0.0.1.js`.
  The changes escape firmware-supplied values before rendering and bound WS-Man enumeration and script
  interpolation; the build step connects the pages to the new relay. Each modified file keeps its original
  copyright header and carries a modification note (marked `amt-console:`, the project's technical name).
- **Parts of `web/` are reused by the browser SDK.** `sdk/vendored/` holds the AMT terminal, IDE-R and zlib code,
  with their original headers.

## License

The upstream code is licensed under the Apache License 2.0 (`web/LICENSE`, `LICENSE`). Third-party code bundled by
upstream (Forge, PKI.js, FileSaver.js, zlib.js) keeps its own license; see [NOTICE](NOTICE).
