#!/usr/bin/env node
// Static checks for the web UI in app/: the rules from docs/zh-CN/ui-spec.md that a machine can verify.
// Run from the repository root:  node tools/check-app.mjs
// It also inspects app/dist when a production build exists (run `npm --prefix app run build` first in CI).
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const app = join(root, 'app');

// Runtime dependencies are kept to this list on purpose (small attack surface, no CDN).
// Adding one is fine after discussion in an issue: extend the list in the same pull request.
const ALLOWED_DEPS = ['react', 'react-dom', 'react-router-dom', '@tanstack/react-query'];
const ALLOWED_DEV = [
  'vite', '@vitejs/plugin-react', 'typescript', 'vitest', 'jsdom',
  '@testing-library/react', '@testing-library/dom', '@testing-library/user-event', '@testing-library/jest-dom',
  '@types/react', '@types/react-dom', '@types/node',
];

const errors = [];
const warnings = [];
const fail = (rule, where, fix) => errors.push({ rule, where, fix });
const rel = (p) => relative(root, p).split('\\').join('/');
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

function walk(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.DS_Store') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function scan(files, re, { rule, fix, skip = () => false }) {
  for (const p of files) {
    const r = rel(p);
    if (skip(r)) continue;
    readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
      re.lastIndex = 0;
      if (re.exec(line)) fail(rule, `${r}:${i + 1}  ${line.trim().slice(0, 120)}`, fix);
    });
  }
}

if (!existsSync(join(app, 'package.json'))) {
  console.error('app/package.json not found. Run this from the repository root.');
  process.exit(2);
}

// 1. Dependencies.
const pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
for (const name of Object.keys(pkg.dependencies ?? {})) {
  if (ALLOWED_DEPS.includes(name)) continue;
  fail('dependencies', `app/package.json dependencies: ${name}`,
    ALLOWED_DEV.includes(name) ? 'This is a build/test tool: move it to devDependencies.'
      : `Not on the runtime allow-list (${ALLOWED_DEPS.join(', ')}). Discuss in an issue first.`);
}
for (const name of Object.keys(pkg.devDependencies ?? {})) {
  if (ALLOWED_DEV.includes(name)) continue;
  fail('dependencies', `app/package.json devDependencies: ${name}`,
    ALLOWED_DEPS.includes(name) ? 'This is a runtime dependency: move it to dependencies.'
      : 'Not on the dev allow-list. Discuss in an issue first.');
}

const src = walk(join(app, 'src')).filter((p) => /\.(css|ts|tsx)$/.test(p));
const isTest = (r) => /\.test\.tsx?$/.test(r) || r.includes('/__tests__/');
const isMock = (r) => r.startsWith('app/src/api/mock/') || r === 'app/src/sdk/mock.ts';

// 2. Design tokens: the app's copy must equal design/tokens.css.
const tokensApp = join(app, 'src', 'styles', 'tokens.css');
const tokensDesign = join(root, 'design', 'tokens.css');
if (!existsSync(tokensApp)) fail('tokens', 'app/src/styles/tokens.css', 'Missing: copy design/tokens.css here.');
else if (existsSync(tokensDesign) && sha(tokensApp) !== sha(tokensDesign)) {
  fail('tokens', 'app/src/styles/tokens.css', 'Differs from design/tokens.css. Change design/tokens.css and copy it over.');
}

// 3. Colours only come from tokens.css.
scan(src, /(?<![&\w])#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|\b(?:rgb|rgba|hsl|hsla)\(/g, {
  rule: 'hard-coded colour',
  fix: 'Use a variable from tokens.css (var(--…)).',
  skip: (r) => r === 'app/src/styles/tokens.css' || isMock(r) || isTest(r),
});

// 4. Browser storage: only the last-opened device id may be stored.
scan(src, /\bsessionStorage\b/g, { rule: 'browser storage', fix: 'sessionStorage is not used.', skip: isTest });
scan(src, /\blocalStorage\b/g, {
  rule: 'browser storage',
  fix: 'localStorage is only allowed in src/lib/lastDevice.ts (key amt.lastDevice).',
  skip: (r) => r === 'app/src/lib/lastDevice.ts' || isTest(r),
});

// 5. Streams go through the SDK only; the legacy web/ sources are not imported.
scan(src, /\bWebSocket\b/g, { rule: 'WebSocket', fix: 'Open streams through the SDK (src/sdk/).', skip: isTest });
scan(src, /(?:from|import\()\s*['"`][^'"`]*\/web\//g, { rule: 'legacy import', fix: 'Do not import files from web/.' });

// 6. No global keyboard listeners: the remote desktop needs the keyboard.
scan(src, /(?:window|document|document\.body|document\.documentElement)\s*\.\s*addEventListener\(\s*['"`]key(?:down|up|press)|(?:window|document)\s*\.\s*onkey(?:down|up|press)\s*=/g, {
  rule: 'global key listener',
  fix: 'Listen on the element itself (dialogs and menus handle Esc with their own onKeyDown).',
  skip: isTest,
});

// 7. No external URLs in the UI sources.
scan(src, /https?:\/\/(?!www\.w3\.org\/)/g, {
  rule: 'external URL',
  fix: 'The UI must not reference external addresses.',
  skip: (r) => isMock(r) || isTest(r),
});

// 8. Production build (only when app/dist exists).
const dist = join(app, 'dist');
if (existsSync(dist)) {
  for (const p of walk(dist)) {
    const r = rel(p);
    if (!/\.(js|css|html|json|map|txt|svg)$/.test(p)) continue;
    const text = readFileSync(p, 'utf8');
    if (text.includes('AMT_MOCK_BUILD')) fail('mock in production build', r, 'Mock code must only load behind VITE_MOCK=1 via dynamic import (see src/main.tsx). Rebuild without VITE_MOCK.');
    if (p.endsWith('.html')) {
      if (/<(?:script|link|img|iframe)\b[^>]*\b(?:src|href)=["']?(?:https?:)?\/\//.test(text)) fail('external URL', r, 'The page loads an external resource.');
      if (/<script(?![^>]*\bsrc=)[^>]*>\s*\S/.test(text)) fail('inline script', r, 'Inline <script> is blocked by the Content-Security-Policy.');
    }
    if (p.endsWith('.css') && /url\(\s*["']?(?:https?:)?\/\/|@import\s+(?:url\()?\s*["']?https?:/.test(text)) fail('external URL', r, 'The stylesheet references an external resource.');
  }
}

// 9. Vocabulary hints for user-facing Chinese text (warnings only; see docs/zh-CN/ui-spec.md §8).
const vocab = /KVM|\bSOL\b|IDE-?R\b|2FA|\bMFA\b|\bOTP\b|登出|注销|离线|不可达|软关机|硬关机|双因素|动态口令|备用码|经典模式|远程控制/;
for (const p of src) {
  const r = rel(p);
  if (isMock(r) || isTest(r) || !/\.tsx?$/.test(p)) continue;
  readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
    const m = vocab.exec(line);
    if (m) warnings.push(`${r}:${i + 1}  "${m[0]}": if this is shown to users, use the wording from ui-spec §8`);
  });
}

if (warnings.length) {
  console.log(`Hints (${warnings.length}, not failures):`);
  for (const w of warnings.slice(0, 40)) console.log('  ' + w);
}
if (errors.length) {
  console.log(`\ncheck-app failed (${errors.length}):`);
  for (const e of errors.slice(0, 80)) console.log(`\n  [${e.rule}] ${e.where}\n    fix: ${e.fix}`);
  process.exit(1);
}
console.log('check-app passed');
