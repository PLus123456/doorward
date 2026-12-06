# Contributing to Doorward

Thanks for helping. Bug reports, fixes, translations and tests on real AMT hardware are all welcome.
中文也可以：issue 和 PR 用中文写没有问题。

## Before you start

- For anything larger than a small fix, open an issue first so we can agree on the approach.
- Security problems go through a private advisory, not a public issue. See [SECURITY.md](SECURITY.md).
- Never put real AMT passwords, console passwords, TOTP secrets or addresses of your own network into issues,
  tests, fixtures, logs or commits. Use the AMT simulator (`tools/fake-amt.mjs`) and documentation addresses
  (`192.0.2.0/24`, `198.51.100.0/24`).

## Setting up

You need Node.js 20.19 or newer (the deployment target runs 20.19).

```bash
npm --prefix server ci --ignore-scripts
npm --prefix server run build      # legacy console, needed by some tests and the demo
npm --prefix app ci
```

- `node tools/demo.mjs` runs the full stack with a simulated device at <http://127.0.0.1:3010>.
- `cd app && VITE_MOCK=1 npm run dev` runs the interface on mock data
  (users `admin` / `operator` / `viewer`, password `mock`, any six digits).

## Checks

Run these before you push; CI runs the same:

```bash
npm --prefix server test
npm --prefix app run typecheck
npm --prefix app test
npm --prefix app run build && node tools/check-app.mjs
bash tools/ops/security-check.sh   # optional locally, needs Chrome or Chromium
```

## How the code is organised

- The API and SDK types live in [`contract/contract.ts`](contract/contract.ts) and are described in
  [`docs/api.md`](docs/api.md). If you change an endpoint, update both in the same pull request, and update the
  mock in `app/src/api/mock/` so the interface can still run without a backend.
- The browser never opens a WebSocket on its own: streams go through `sdk/`.
- The interface follows [`docs/zh-CN/ui-spec.md`](docs/zh-CN/ui-spec.md). Its first rule is that the interface
  must not lie: show "unknown" rather than a guess, and keep the last good data with a notice instead of
  replacing a page with an error. Colours come from [`design/tokens.css`](design/tokens.css) only
  (`app/src/styles/tokens.css` is a copy and must stay identical).
- New runtime dependencies are rare. `tools/check-app.mjs` holds the allow-list for `app/`; the server has three
  runtime dependencies. Only permissive licenses (MIT, BSD, Apache-2.0, ISC).
- Files under `web/` come from MeshCommander. If you change one, keep the original copyright header and add a
  one-line modification note.
- Code identifiers are English. Many existing comments and the interface text are Chinese; either language is
  fine for new comments.

## Commits and pull requests

- Keep each pull request focused. Describe what changed and how you tested it.
- Write commit messages in English, in the imperative ("Fix …", "Add …").
- Add or update tests for behaviour changes. Security-relevant behaviour also gets a line in the verification
  checklist in [`docs/security.md`](docs/security.md).
- By contributing you agree that your contribution is licensed under the Apache License 2.0.

## Translations

The interface is Chinese-only today. If you want to work on an English (or other) translation, open an issue
first: the strings are not yet extracted, and we should agree on how before anyone starts.
