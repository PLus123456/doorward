## What and why

<!-- What does this change, and what problem does it solve? Link the issue if there is one. -->

## How it was tested

<!-- Commands you ran, and whether you tried it in the demo, the mock interface or on real hardware. -->

## Checklist

- [ ] `npm --prefix server test` and `npm --prefix app test` pass
- [ ] `npm --prefix app run typecheck` and `node tools/check-app.mjs` pass
- [ ] API changes are reflected in `contract/contract.ts`, `docs/api.md` and the mock in `app/src/api/mock/`
- [ ] No real passwords, secrets or private network addresses in code, tests or screenshots
