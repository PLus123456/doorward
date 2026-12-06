# Design

[`tokens.css`](tokens.css) defines every colour, font, size and radius the web interface uses: a dark device rail
on the left and a light workspace on the right, with one teal accent. The interface reads them as CSS variables
(`var(--accent)` and so on) and never hard-codes a colour.

- `app/src/styles/tokens.css` is a copy of this file and must stay identical. Change this file, copy it over, and
  run `node tools/check-app.mjs`, which fails if the two differ or if a component uses a literal colour.
- Status colours have a fixed meaning: green for on and healthy, orange for things to watch (unencrypted, asleep,
  waiting for consent), red for faults and destructive actions, grey dots for off or idle.
- Interactive elements are at least 44 px high (`--h-control`).

The logo is in [`docs/assets/logo.svg`](../docs/assets/logo.svg): an arched doorway with a console prompt inside,
in the rail colours (`--rail`, `--rail-accent`, `--rail-accent-wash`).
