# Doorward browser SDK

Plain ES modules (no build step) that open the three stream types through a Doorward server: remote desktop,
serial terminal and IDE-R image mounting. The web interface in `app/` uses it; you can use it from your own page
served by the same Doorward origin.

For each stream the SDK reads the CSRF token from `GET /api/session`, asks for a single-use ticket
(`POST /api/stream-tickets`) and opens `wss://<origin>/api/stream?ticket=…`; the session cookie does the rest. All AMT redirection protocol details (RFB for the
desktop, SOL, IDE-R) stay inside the SDK. Types are in [`index.d.ts`](index.d.ts) and
[`contract/contract.ts`](../contract/contract.ts); the API is described in [docs/api.md](../docs/api.md).

```js
import amtSdk from './sdk/index.js';

// Remote desktop: the SDK draws into the canvas and captures keyboard and mouse on it.
const canvas = document.querySelector('canvas');
canvas.tabIndex = 0;
const desktop = amtSdk.openDesktop({ deviceId, canvas, quality: 'color64k' });
desktop.onState((state, info) => {
  if (state === 'consent') desktop.submitConsentCode(prompt('Code shown on the remote screen'));
  if (state === 'closed') console.log('closed:', info.reason, info.message);
});
desktop.sendCtrlAltDel();

// Serial-over-LAN terminal rendered into a container.
const terminal = amtSdk.openTerminal({ deviceId, container: document.querySelector('#terminal') });

// Mount an ISO image; the file stays in the browser and is read block by block.
const media = amtSdk.mountMedia({ deviceId, cdrom: fileInput.files[0] });
media.onStats(({ reads }) => console.log('blocks read:', reads));
```

Every session has `state`, `onState()`, `onStats()` and `close()`. When a session ends, `onState` reports why
(`user`, `busy`, `auth`, `unreachable`, `disabled`, `denied`, `kicked`, `timeout` or `error`) with a message
meant for display.

`vendored/` contains the AMT terminal, IDE-R and zlib code from MeshCommander, with their original headers.
