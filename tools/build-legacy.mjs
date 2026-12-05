import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { LEGACY_PANELS, validateLegacyRequest } from '../server/legacy-request.mjs';
import { compileLegacy, compileLegacyScriptRunner, replaceRequired } from './legacy/compiler.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const staticFiles = [
  'LICENSE', 'styles-commander.css', 'common-0.0.1.js', 'forge.js/forge.bundle.js',
  'filesaver.1.1.20151003.js', 'scriptblocks.txt',
  'images-commander/logo.png', 'images-commander/info.gif', 'images-commander/warn.gif', 'images-commander/error.gif',
];
const ownershipFile = '.amt-console-legacy';
const ownershipText = 'amt-console legacy build\n';
const assetTag = /<!-- amt-console legacy assets: ([0-9a-f]{64}) ([0-9a-f]{64}|-) -->/;

function compileWsman(source) {
  source = replaceRequired(source, 'if ((data != null) && (!wsresponse || wsresponse == null) && (status == 200)) {',
    'if (wsresponse == null && status == 200) {');
  source = replaceRequired(source, "var header = xml.getElementsByTagName('Header')[0], t;\n            if (!header) header = xml.getElementsByTagName('a:Header')[0];",
    'var envelope = xml.documentElement;\n'
    + '            if (envelope?.localName !== "Envelope" || envelope.namespaceURI !== "http://www.w3.org/2003/05/soap-envelope") return null;\n'
    + '            var elements = Array.from(envelope.children).filter((child) => child.namespaceURI === envelope.namespaceURI);\n'
    + "            var header = elements.find((element) => element.localName === 'Header'), t;");
  source = replaceRequired(source, "var body = xml.getElementsByTagName('Body')[0];\n            if (!body) body = xml.getElementsByTagName('a:Body')[0];",
    "var body = elements.find((element) => element.localName === 'Body');");
  source = source.replaceAll('header.childNodes', 'header.children').replaceAll('node.childNodes', 'node.children');
  source = source.replaceAll('body.childNodes', 'body.children');
  for (const field of ['header', 'node']) {
    const line = `var child = ${field}.children[i];`;
    source = replaceRequired(source, line, line + '\n'
      + '            if (Object.hasOwn(Object.prototype, child.localName) || child.localName === "prototype") continue;\n'
      + '            if (/^(?:PSKPassPhrase|Password|DigestPassword|PACPassword|RSEPassword|PrivateKey)$/i.test(child.localName)) continue;');
  }
  source = replaceRequired(source, /            if \(\(child\.attributes != null\) && \(child\.attributes\.length > 0\)\) \{[\s\S]*?^\s*\}\n\s*\}\n/m,
    '            var attributes = Array.from(child.attributes).filter((attr) => attr.namespaceURI !== "http://www.w3.org/2000/xmlns/");\n'
    + '            if (attributes.length > 0) {\n'
    + "                childObj = { 'Value': data };\n"
    + "                for (var attr of attributes) { childObj['@' + attr.name] = attr.value; }\n"
    + '            }\n');
  source = replaceRequired(source, "console.log('_ParseWsmanRec failed', body, ex); return null;", 'return null;');
  source = replaceRequired(source, "            console.log('Unable to parse XML: ' + xml + ', ' + ex);\n", '');
  source = replaceRequired(source, /^    function _turnToXml\(text\) \{[\s\S]*?^    \}\n/m,
    "    function _turnToXml(text) { return new DOMParser().parseFromString(text, 'text/xml'); }\n");
  return `// amt-console：安全处理失败或格式不完整的响应，避免记录原始 XML。\n${source}`;
}

function compileAmt(source) {
  for (const method of ['Unprovision', 'PartialUnprovision', 'ResetFlashWearOutProtection']) {
    const pattern = new RegExp(`^    obj\\.AMT_SetupAndConfigurationService_${method} = .*\\n`, 'm');
    source = replaceRequired(source, pattern, '');
  }
  source = replaceRequired(source, /^ {8}console\.log\(JSON\.stringify\(\{ "WiFiEndpoint"[^\n]*\n/m, '');
  source = replaceRequired(source, /^ {20}console\.log\(e \+ ' ' \+ responses\.Body\['EventRecords'\]\[i\]\)\n/m, '');
  source = replaceRequired(source, /^ {16}\/\/ ###BEGIN###\{!Mode-MeshCentral2\}\n {16}\/\/ NodeJS detection\n[\s\S]*?^ {16}\/\/ ###BEGIN###\{Mode-MeshCentral2\}\n( {16}e = window\.atob\(ra\[i\]\);\n) {16}\/\/ ###END###\{Mode-MeshCentral2\}\n/m,
    '                e = window.atob(ra[i]);\n');
  // 枚举后续页仍使用原请求的类，有的设备响应省略 ResourceURI。
  source = replaceRequired(source, '_EnumStartSink(name, response, callback, resuri, xstatus, tag0);',
    '_EnumStartSink(name, response, callback, obj.CompleteName(name), xstatus, tag0);');
  for (const items of ['[]', 'items']) {
    source = replaceRequired(source, `_EnumContinueSink(name, response, callback, resuri, ${items}, xstatus, tag,`,
      `_EnumContinueSink(name, response, callback, obj.CompleteName(name), ${items}, xstatus, tag,`);
  }
  return `// amt-console：构建版本省略取消配置等专用方法。服务端验证全部写操作。\n${source}`;
}

function compileCertificates(source) {
  source = source.replaceAll('catch (e) { console.log(e); }', 'catch (e) { }');
  source = replaceRequired(source, /^    console\.log\('Loading: ' \+ url\);\n/m, '');
  source = replaceRequired(source, "console.log('Error: ' + err.message); func(url, null);", 'func(url, null);');
  return '// amt-console：证书解析失败时不记录对象或远程地址。\n' + source;
}

async function readOptional(path, encoding) {
  try { return await readFile(path, encoding); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function ensureDirectory(path) {
  try { await mkdir(path); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!(await lstat(path)).isDirectory()) throw new Error(`高级控制台输出需要普通目录：${path}`);
}

async function takeBuildLock(path) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try { return await open(path, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error(`已有高级控制台构建锁：${path}`);
      await setTimeout(50);
    }
  }
}

async function readPreviousBuild(output) {
  const entries = await readdir(output);
  const previous = await readOptional(join(output, 'index.html'), 'utf8');
  const marker = await readOptional(join(output, ownershipFile), 'utf8');
  const active = previous?.match(assetTag);
  // 兼容最初的平铺版本。它有本工具的页面和脚本标记。
  const olderScript = entries.includes('legacy-console.js')
    ? await readOptional(join(output, 'legacy-console.js'), 'utf8') : null;
  const hadFlatBuild = olderScript?.startsWith('/* MeshCommander（Ylian Saint-Hilaire，Apache-2.0）。amt-console');
  const flatBuild = previous?.includes('<script src="legacy-console.js"></script>') && hadFlatBuild;
  if (marker === ownershipText && (previous === null || active || flatBuild)) {
    return { active, removeFlat: Boolean(active && hadFlatBuild) };
  }
  if (entries.length > 0 && !flatBuild) throw new Error(`已有目录并非高级控制台构建产物：${output}`);
  await writeFile(join(output, ownershipFile), ownershipText, { flag: 'wx' });
  return { active, removeFlat: false };
}

async function prepareBuild(themePath) {
  const source = new URL('../web/', import.meta.url);
  const tools = new URL('./legacy/', import.meta.url);
  const theme = await readOptional(themePath);
  const readSource = (name) => readFile(new URL(name, source), 'utf8');
  const { html, script } = compileLegacy(await readSource('index.html'), theme !== null);
  const upstreamScripts = new Map([
    ['amt-wsman-0.2.0.js', compileWsman], ['amt-0.2.0.js', compileAmt],
    ['amt-script-0.2.0.js', compileLegacyScriptRunner], ['amt-certificates-0.0.1.js', compileCertificates],
  ]);
  const compiledScripts = await Promise.all([...upstreamScripts].map(async ([filename, compile]) => {
    const code = compile(await readSource(filename));
    new Script(code, { filename });
    return [filename, code];
  }));
  const assets = new Map(await Promise.all([
    ...staticFiles.map(async (name) => [name, await readFile(new URL(name, source))]),
    ...['events.mjs', 'transport.mjs', 'browser.mjs'].map(async (name) => [`legacy-${name}`, await readFile(new URL(name, tools))]),
    readFile(new URL('legacy.css', tools)).then((css) => ['legacy.css', css]),
  ]));
  for (const [name, code] of compiledScripts) assets.set(name, code);
  assets.set('legacy-console.js', script);
  const parameters = `export const LEGACY_PANELS = Object.freeze(${JSON.stringify(LEGACY_PANELS)});\n\n`
    + `export ${validateLegacyRequest.toString()}\n`;
  assets.set('legacy-parameters.mjs', parameters);
  if (theme !== null) assets.set('legacy-theme.css', theme);
  return { html, assets };
}

async function publishBuild(output, { html, assets }, { active: previous, removeFlat }) {
  const hash = createHash('sha256').update(html);
  for (const [name, data] of assets) hash.update(name).update(createHash('sha256').update(data).digest());
  const version = hash.digest('hex');
  const retained = previous?.[1] === version ? previous[2] : (previous?.[1] ?? '-');
  const base = join(output, 'assets');
  await ensureDirectory(base);
  const generation = join(base, version);
  const staging = await mkdtemp(join(dirname(output), '.legacy-'));
  try {
    if (await readOptional(join(generation, ownershipFile), 'utf8') !== ownershipText) {
      const scratch = join(staging, 'assets');
      await mkdir(scratch);
      const writes = await Promise.allSettled([...assets].map(async ([name, data]) => {
        const filename = join(scratch, name);
        await mkdir(dirname(filename), { recursive: true });
        await writeFile(filename, data);
      }));
      const failed = writes.find((write) => write.status === 'rejected');
      if (failed) throw failed.reason;
      await writeFile(join(scratch, ownershipFile), ownershipText);
      await rename(scratch, generation);
    }

    // 整套资源可用后才切换入口。保留前一版供已打开的页面读取。
    const page = html.replace(/\b(src|href)="([^"]+)"/g, (match, attr, value) => (
      assets.has(value) ? `${attr}="assets/${version}/${value}"` : match
    )).replace('<!DOCTYPE html>', `<!DOCTYPE html>\n<!-- amt-console legacy assets: ${version} ${retained} -->`);
    await writeFile(join(staging, 'index.html'), page);
    await rename(join(staging, 'index.html'), join(output, 'index.html'));
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name) && entry.name !== version && entry.name !== retained) {
        const old = join(base, entry.name);
        if (await readOptional(join(old, ownershipFile), 'utf8') === ownershipText) await rm(old, { recursive: true });
      }
    }
    if (removeFlat) {
      for (const filename of [...assets.keys(), 'legacy-theme.css']) {
        try { await unlink(join(output, filename)); }
        catch (error) { if (!['ENOENT', 'EISDIR', 'EPERM'].includes(error.code)) throw error; }
      }
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function buildLegacy({
  output = join(project, 'server/dist/legacy'),
  themePath = join(project, 'app/legacy-theme.css'),
} = {}) {
  const build = await prepareBuild(themePath);
  output = resolve(output);
  const parent = dirname(output);
  await mkdir(parent, { recursive: true });
  const lockPath = join(parent, `.${basename(output)}.build-lock`);
  const lock = await takeBuildLock(lockPath);
  try {
    await ensureDirectory(output);
    const previous = await readPreviousBuild(output);
    await publishBuild(output, build, previous);
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildLegacy();
  console.log('高级控制台已构建到 server/dist/legacy/。');
}
