import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { buildLegacy } from '../../tools/build-legacy.mjs';
import { compileLegacy, compileLegacyScriptRunner, selectFeatures } from '../../tools/legacy/compiler.mjs';
import { dispatchLegacyAction, trackLegacyActivity } from '../../tools/legacy/events.mjs';
import { createLegacyComm, legacyFrame, parseStorageListing } from '../../tools/legacy/transport.mjs';
import { LEGACY_PANELS, parseLegacyRequest } from '../legacy-request.mjs';

test('构建器按功能配对交叉标记，处理否定与缺损标记', () => {
  const source = [
    'a', '<!-- ###BEGIN###{Network} -->', 'b', '// ###BEGIN###{!Script}', 'c',
    '<!-- ###END###{Network} -->', 'd', '// ###END###{!Script}', 'e',
  ].join('\n');
  assert.equal(selectFeatures(source, new Set(['Network'])), 'a\nb\nc\nd\ne');
  assert.equal(selectFeatures(source, new Set(['Script'])), 'a\ne');
  assert.throws(() => selectFeatures('// ###BEGIN###{Network}', new Set()), /结束标记/);
  assert.throws(() => selectFeatures('// ###END###{Network}', new Set()), /开始标记/);
});

test('高级构建产物只包含高级面板及站内资源，主题可选', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'amt-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'dist');
  const themePath = join(dir, 'theme.css');
  await buildLegacy({ output, themePath });

  const readIndex = () => readFile(join(output, 'index.html'), 'utf8');
  const assetsDirectory = (index) => join(output, 'assets', /legacy assets: ([0-9a-f]{64}) /.exec(index)[1]);
  const index = await readIndex();
  const firstAssets = assetsDirectory(index);
  const readAsset = (name, directory = firstAssets) => readFile(join(directory, name), 'utf8');
  const pageScript = await readAsset('legacy-console.js');
  const assets = await readdir(firstAssets, { recursive: true });
  assert.deepEqual(
    [...index.matchAll(/<div id="p(\d+)"/g)].map((match) => Number(match[1])).sort((a, b) => a - b),
    LEGACY_PANELS,
  );
  assert.doesNotMatch(index, /<script(?:\s+type="text\/javascript")?>|\son\w+\s*=|<iframe|###BEGIN###/i);
  assert.doesNotMatch(index + pageScript, /webrelay\.ashx|Secure Erase|Remote Platform Erase|require\('nw\.gui'\)|amt-scanner|localStorage|window\.open\(/);
  assert.doesNotMatch(pageScript, /console\.log\('(?:wifiepsettinginput|netAuthProfile|netAuthSettings)/);
  const amtScript = await readAsset('amt-0.2.0.js');
  assert.doesNotMatch(amtScript, /obj\.AMT_SetupAndConfigurationService_(Partial)?Unprovision =|console\.log\(JSON\.stringify|new Function\s*\(/);
  assert.doesNotMatch(await readAsset('amt-script-0.2.0.js'), /console\.log\((?:argsval|obj\.toString)/);
  const wsman = await readAsset('amt-wsman-0.2.0.js');
  assert.doesNotMatch(wsman, /console\.log\([^\n]*(?:xml|body)|new Function\s*\(/);
  const parseWsman = runInNewContext(wsman + '\nWsmanStackCreateService().ParseWsman;', { CreateWsmanComm: () => ({}) });
  const ns = 'http://www.w3.org/2003/05/soap-envelope';
  const child = (localName, children = [], textContent = '', attributes = []) => ({ localName, children, textContent, attributes, namespaceURI: ns, childElementCount: children.length });
  const wifi = child('CIM_WiFiEndpointSettings', [
    child('SSID', [], '演示网络'), child('PSKPassPhrase', [], 'opaque'), child('PACPassword', [], 'opaque'),
  ], '', [{ namespaceURI: 'http://www.w3.org/2000/xmlns/', name: 'xmlns:r', value: 'urn:demo' }]);
  const reply = parseWsman({ childNodes: [], documentElement: child('Envelope', [
    child('Header'), child('Body', [child('PullResponse', [child('Items', [wifi])])]),
  ]) });
  assert.equal(reply.Body.Items.CIM_WiFiEndpointSettings.SSID, '演示网络');
  assert.equal(reply.Body.Items.CIM_WiFiEndpointSettings.PSKPassPhrase, undefined);
  assert.equal(reply.Body.Items.CIM_WiFiEndpointSettings.PACPassword, undefined);
  assert.ok(assets.includes('LICENSE'));
  assert.ok(assets.includes('scriptblocks.txt'));
  assert.ok(assets.includes('legacy-events.mjs'));
  assert.doesNotMatch(index, /legacy-theme\.css/);
  const { validateLegacyRequest } = await import(pathToFileURL(join(firstAssets, 'legacy-parameters.mjs')));
  const query = new URLSearchParams('device=fake-amt&panel=8&embed=1');
  assert.deepEqual(validateLegacyRequest(query), { fields: {}, value: parseLegacyRequest(query) });

  await writeFile(themePath, '#id_mainarea { color: navy; }\n');
  await buildLegacy({ output, themePath });
  const themedIndex = await readIndex();
  assert.match(themedIndex, /href="assets\/[0-9a-f]{64}\/legacy-theme\.css"/);
  assert.equal(await readAsset('legacy-theme.css', assetsDirectory(themedIndex)), '#id_mainarea { color: navy; }\n');
  assert.equal(await readAsset('legacy-console.js'), pageScript);
  await rm(themePath);
  await Promise.all([buildLegacy({ output, themePath }), buildLegacy({ output, themePath })]);
  let current = await readIndex();
  assert.equal(assetsDirectory(current), firstAssets);
  await assert.rejects(readAsset('legacy-theme.css'), { code: 'ENOENT' });
  assert.equal((await readdir(join(output, 'assets'))).length, 2);

  await writeFile(themePath, '#id_mainarea { color: green; }\n');
  await buildLegacy({ output, themePath });
  current = await readIndex();
  assert.equal(await readAsset('legacy-theme.css', assetsDirectory(current)), '#id_mainarea { color: green; }\n');
  assert.equal(await readAsset('legacy-console.js'), pageScript);
  await assert.rejects(readAsset('legacy-theme.css', assetsDirectory(themedIndex)), { code: 'ENOENT' });
  assert.equal((await readdir(join(output, 'assets'))).length, 2);

  await writeFile(join(dir, 'other.txt'), '需要保留\n');
  await assert.rejects(buildLegacy({ output: dir, themePath }), /并非高级控制台/);
  assert.equal(await readFile(join(dir, 'other.txt'), 'utf8'), '需要保留\n');
  assert.equal(await readIndex(), current);

  const flatOutput = join(dir, 'prior');
  await mkdir(flatOutput);
  const flatIndex = '<!DOCTYPE html>\n<script src="legacy-console.js"></script>\n';
  await writeFile(join(flatOutput, 'index.html'), flatIndex);
  await writeFile(join(flatOutput, 'legacy-console.js'), pageScript);
  await buildLegacy({ output: flatOutput, themePath });
  assert.doesNotMatch(await readFile(join(flatOutput, 'index.html'), 'utf8'), /src="legacy-console\.js"/);
  assert.equal(await readFile(join(flatOutput, 'legacy-console.js'), 'utf8'), pageScript);
  await buildLegacy({ output: flatOutput, themePath });
  await assert.rejects(readFile(join(flatOutput, 'legacy-console.js')), { code: 'ENOENT' });
});

test('高级参数要求已登记设备格式和固定面板，拒绝旧地址参数', () => {
  assert.deepEqual(parseLegacyRequest(new URLSearchParams()), { deviceId: null, panel: null, embed: false });
  assert.deepEqual(parseLegacyRequest(new URLSearchParams('device=fake-amt&embed=0')), {
    deviceId: 'fake-amt', panel: null, embed: false,
  });
  for (const panel of LEGACY_PANELS) {
    assert.deepEqual(parseLegacyRequest(new URLSearchParams(`device=fake-amt&panel=${panel}&embed=1`)), {
      deviceId: 'fake-amt', panel, embed: true,
    });
  }
  for (const invalid of [
    'device=fake-amt&device=other', 'device=fake-amt&panel=01', 'device=fake-amt&panel=14',
    'device=fake-amt&panel=8&embed=2', 'embed=1', 'panel=8', 'device=fake-amt&embed=1',
    'device=a%2Fb', 'device=fake-amt&panel=8&host=example.invalid&port=16992',
  ]) {
    assert.throws(() => parseLegacyRequest(new URLSearchParams(invalid)), { status: 422, code: 'validation' });
  }
});

test('高级网络面板区分四种 Ping 响应状态，缺字段时显示未读到状态', async () => {
  const { context, element } = await legacyRenderingFixture();
  context.fullscreenonly = false;
  context.amtFirstPull = 4;
  context.xxAccountAdminName = 'fixture';
  context.amtsysstate = {
    AMT_GeneralSettings: { response: {} },
    AMT_EthernetPortSettings: { responses: [{ IPAddress: '192.0.2.20', MACAddress: '02-00-00-00-00-20' }] },
  };

  const expectedLabels = [
    [false, false, 'Disabled'], [1, 0, 'ICMP response'],
    [false, true, 'RMCP response'], [true, 1, 'ICMP & RMCP response'],
    [undefined, undefined, '未读到状态'], [undefined, false, '未读到状态'], [true, undefined, '未读到状态'],
    [null, true, '未读到状态'], [2, false, '未读到状态'],
  ];
  for (const [icmp, rmcp, label] of expectedLabels) {
    context.amtsysstate.AMT_GeneralSettings.response = {
      ...(icmp === undefined ? {} : { PingResponseEnabled: icmp }),
      ...(rmcp === undefined ? {} : { RmcpPingResponseEnabled: rmcp }),
    };
    context.updateSystemStatus();
    const row = element('id_TableNetworkSettingsSpan').innerHTML.match(/Respond to ping<td class=r1>(.*?)<tr>/s)?.[1];
    assert.ok(row?.includes(label), `Ping 响应应显示 ${label}`);
    assert.equal(row.includes('showPingActionDlg()'), label !== '未读到状态');
  }
});

async function legacyRenderingFixture() {
  const [page, common] = await Promise.all(['index.html', 'common-0.0.1.js'].map((name) =>
    readFile(new URL(`../../web/${name}`, import.meta.url), 'utf8')));
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, { style: {} });
    return elements.get(id);
  };
  const context = {
    document: { currentScript: { src: '/legacy/assets/fixture/legacy-console.js' }, getElementById: element },
    legacyPage: { eventPrefix: 'fixture:' },
  };
  const { html, script } = compileLegacy(page);
  runInNewContext(common + '\n' + script, context);
  return { context, element, html };
}

test('高级脚本编辑器通过 Load 保留块键和参数原值，页面使用转义文本及数字编号', async () => {
  const { context, element } = await legacyRenderingFixture();
  const runner = await readFile(new URL('../../web/amt-script-0.2.0.js', import.meta.url), 'utf8');
  Object.assign(context, { window: context, Blob, atob, btoa, currentView: 20,
    rstr_md5: () => assert.fail('导入不执行脚本'), });
  runInNewContext(compileLegacyScriptRunner(runner), context);
  let scriptText = '';
  Object.defineProperty(element('scriptarea'), 'value', {
    get: () => scriptText,
    set: (value) => { scriptText = value.replace(/\r\n?/g, '\n'); },
  });
  context.FileReader = class {
    readAsText(file) { this.onload({ target: { result: file.text } }); }
    readAsBinaryString(file) { this.onload({ target: { result: file.bytes } }); }
  };
  element('blockfilter').value = '';

  const label = 'Desk & "North" < 2';
  const shown = 'Desk &amp; &quot;North&quot; &lt; 2';
  const key = 'Plan & "North"';
  const paramKey = 'Note & "Name"';
  const choice = 'West & "2"';
  const vars = {
    [paramKey]: { name: label, desc: label, value: label, type: 1, maxlength: 32 },
    count: { name: 'Count', desc: label, value: 2, type: 2 },
    room: { name: 'Room', desc: label, value: choice, type: 3, values: { [choice]: label, east: 'East & "1"' } },
    privateText: { name: 'Masked text', desc: label, value: 'Example only', type: 4 },
    rooms: { name: 'Rooms', desc: label, value: [choice], type: 5, values: { [choice]: label, east: 'East & "1"' } },
    attachment: { name: 'File', desc: label, value: '', type: 6 },
  };
  const block = { name: label, desc: label, vars, code: '' };
  const data = {
    blocks: { [key]: block },
    scriptBlocks: [{ id: 1, xname: key, vars: { [paramKey]: { value: 'Saved & "note"' } } }],
  };
  element('scriptopen').files = [{ text: JSON.stringify(data) }];
  context.script_runScriptDlg('edit');
  context.dialogclose(1);
  const palette = element('blocks').innerHTML;
  assert.ok(palette.includes(`title="${shown}">${shown}</div>`));
  assert.ok(!palette.includes(key));
  const add = /data-legacy-dblclick=fixture:(script_faddblock\(0\))/.exec(palette)?.[1];
  assert.ok(add);
  assert.ok(element('scriptblocks').innerHTML.includes('Saved &amp; &quot;note&quot;'));
  assert.ok(element('scriptblocks').innerHTML.includes('*****'));
  element('blockfilter').value = '"North"';
  context.script_fonfilterchanged();
  assert.equal(element('sblock_0').style.display, '');
  dispatchLegacyAction(add, {}, {}, context);
  assert.equal(context.script_BlockScript[1].xname, key);

  const row = { id: 'xblock_0' };
  const edit = { parentElement: row, hasAttribute: (name) => name === 'data-script-edit' };
  context.script_fonclick({ target: edit });
  assert.equal(element('id_dialogtitle').innerHTML, shown);
  const fields = element('id_dialogOptions').innerHTML;
  assert.ok(fields.includes(`title="${shown}" id=scriptXvalue_0`));
  assert.ok(fields.includes(' id=scriptXvalue_0 value="Saved &amp; &quot;note&quot;" maxlength=32'));
  assert.ok(fields.includes(`<option value=0 selected>${shown}</option>`));
  assert.ok(fields.includes(`id=scriptXvaluex_4-0 checked>${shown}`));
  assert.ok(fields.includes('type=password autocomplete=off'));
  assert.ok(!fields.includes(paramKey));
  element('scriptXvalue_0').value = 'Edited & "note"';
  element('scriptXvalue_1').value = '3';
  element('scriptXvalue_2').value = '1';
  element('scriptXvalue_3').value = 'Example edit';
  element('scriptXvaluex_4-1').checked = true;
  element('scriptXvalue_5').files = [{ bytes: 'Normal & "file"' }];
  context.dialogclose(1);

  let exported;
  context.saveAs = (blob) => { exported = blob; };
  element('scriptsavename').value = 'normal.mescript';
  context.script_saveScript();
  context.dialogclose(1);
  const saved = JSON.parse(await exported.text());
  assert.equal(saved.blocks[key].name, label);
  assert.equal(saved.scriptBlocks[0].xname, key);
  const parameters = saved.scriptBlocks[0].vars;
  assert.equal(parameters[paramKey].value, 'Edited & "note"');
  assert.equal(parameters.room.value, 'east');
  assert.deepEqual(parameters.rooms.value, ['east']);
  assert.equal(atob(parameters.attachment.value), 'Normal & "file"');

  context.script_feditblock(0);
  assert.equal(element('id_dialogtitle').innerHTML, `Edit ${shown}`);
  context.dialogclose(1);
  assert.ok(element('scriptarea').value.includes(`#id=${key}`));
  context.script_onScriptRead({ target: { result: JSON.stringify({ scriptText: '"Check&Status"' }) } }, 'edit');
  assert.ok(element('id_dialogMessage').innerHTML.includes('&quot;Check&amp;Status&quot;'));
});

test('高级脚本 Load 与普通拖入固定为导入，切换面板不能改为执行', async () => {
  const { context, element, html } = await legacyRenderingFixture();
  const loadButton = /value="Load\.\.\."[^>]+data-legacy-static-click="(\d+)"/.exec(html);
  assert.ok(loadButton);
  assert.doesNotMatch(html, /value="Run Script\.\.\."/);
  assert.match(html, /value="Continue"/);

  const reads = [];
  const executions = [];
  let edits = 0;
  const text = '# Normal & "notes"';
  const sample = { name: 'Normal & "notes".mescript', text: JSON.stringify({ scriptText: text, mescript: btoa(text) }) };
  Object.assign(context, { atob, currentView: 20, wsstack: {}, resetScriptButton: () => { edits++; } });
  // 只观察是否到达执行入口，整个用例只用含普通标点的文本。
  context.script_setup = (value) => {
    executions.push(value);
    return { start: (interval) => executions.push(interval) };
  };
  context.FileReader = class {
    readAsText(file) { reads.push(() => this.onload({ target: { result: file.text } })); }
  };
  element('blockfilter').value = '';
  element('scriptarea').value = '# Existing';
  element('scriptopen').files = [sample];

  context.legacyStaticHandlers[Number(loadButton[1])]({});
  assert.equal(element('id_dialogtitle').innerHTML, 'Load Script');
  context.dialogclose(1);
  context.currentView = 8;
  reads.shift()();
  assert.deepEqual(executions, []);
  assert.equal(edits, 0);
  assert.equal(element('scriptarea').value, '# Existing');

  const drop = { dataTransfer: { files: [sample] } };
  context.documentFileSelectHandler(drop);
  assert.equal(reads.length, 0);
  assert.match(element('id_dialogMessage').innerHTML, /Open the Script Editor/);
  context.dialogclose(1);
  context.currentView = 21;
  let storageFile;
  context.UploadToStorage = (file) => { storageFile = file; };
  context.documentFileSelectHandler(drop);
  assert.equal(storageFile, sample);

  context.currentView = 20;
  context.documentFileSelectHandler(drop);
  reads.shift()();
  assert.equal(element('scriptarea').value, text);
  assert.equal(edits, 1);
  assert.deepEqual(executions, []);

  context.currentView = 8;
  context.script_runScriptDlg('run');
  assert.equal(element('id_dialogtitle').innerHTML, 'Run Script');
  context.dialogclose(1);
  context.currentView = 20;
  reads.shift()();
  assert.deepEqual(executions, [text, 100]);
  assert.equal(edits, 1);
  context.script_onScriptRead({ target: { result: JSON.stringify({ scriptText: text }) } }, 'run');
  assert.deepEqual(executions, [text, 100]);
});

test('脚本编辑器只从当前成功编译的文本 Continue 或 Step', async () => {
  const { context, element, html } = await legacyRenderingFixture();
  const runnerSource = await readFile(new URL('../../web/amt-script-0.2.0.js', import.meta.url), 'utf8');
  Object.assign(context, { window: context, atob, btoa, rstr_md5: () => assert.fail('回归用例不执行设备脚本') });
  runInNewContext(compileLegacyScriptRunner(runnerSource), context);

  const sourceArea = element('scriptarea'), compiledArea = element('compiledarea');
  const prepared = [];
  const compile = context.script_compile;
  const unexpectedFailure = '# Normal & "draft"';
  element('blockfilter').value = '';
  context.script_compile = (source, report) => {
    assert.equal(context.editscriptstate, null);
    assert.equal(compiledArea.value, '');
    if (source === unexpectedFailure) throw new Error('compile fixture');
    return compile(source, report);
  };
  context.script_setup = (compiled) => {
    const activity = [];
    const runner = {
      activity, variables: {}, state: 1, ip: 0, script: compiled.slice(6),
      start: () => activity.push('continue'), stop: () => activity.push('stop'), step: () => activity.push('step'),
    };
    prepared.push(runner);
    return runner;
  };

  sourceArea.value = '# Normal & "notes"\n  \t\n';
  context.resetScriptButton();
  const [first] = prepared;
  assert.equal(context.editscriptstate, first);
  assert.match(compiledArea.value, /^247d2945/i);
  context.runScriptButton();
  context.stepScriptButton();
  assert.equal(prepared.length, 1);
  assert.deepEqual(first.activity, ['continue', 'stop', 'step']);

  // 即使程序修改正文没有 input 事件，继续也要重新编译。
  sourceArea.value = '"Work & notes"';
  context.runScriptButton();
  assert.equal(context.editscriptstate, null);
  assert.equal(compiledArea.value, '');
  assert.match(element('id_dialogMessage').innerHTML, /Work &amp; notes/);
  context.stepScriptButton();
  assert.equal(prepared.length, 1);
  assert.deepEqual(first.activity, ['continue', 'stop', 'step', 'stop']);

  sourceArea.value = '# Another set of notes';
  context.resetScriptButton();
  const second = prepared[1];
  const reportStep = second.onStep, reportConsole = second.onConsole;
  const input = /id="scriptarea"[^>]+data-legacy-static-input="(\d+)"/.exec(html);
  assert.ok(input);
  sourceArea.value = unexpectedFailure;
  context.legacyStaticHandlers[Number(input[1])]({});
  assert.equal(context.editscriptstate, null);
  assert.equal(compiledArea.value, '');
  assert.deepEqual(second.activity, ['stop']);
  assert.equal(second.onStep, null);
  assert.equal(second.onConsole, null);
  reportStep(second);
  reportConsole('Old note', second);
  assert.equal(element('console').value, '');
  assert.equal(element('EditScriptStatus').textContent, 'Stopped, No Script');
  context.stepScriptButton();
  assert.equal(context.editscriptstate, null);
  assert.equal(compiledArea.value, '');
  assert.deepEqual(second.activity, ['stop']);

  sourceArea.value = '# New normal notes';
  context.resetScriptButton();
  const third = prepared[2];
  context.script_newScriptDlgOk();
  assert.deepEqual(third.activity, ['stop']);
  assert.equal(sourceArea.value, '');
  assert.equal(context.editscriptstate, prepared[3]);
  context.script_setBuildBlocks({ notes: { name: 'Normal notes', code: '# Work & notes' } });
  context.script_faddblock(0);
  assert.deepEqual(prepared[3].activity, ['stop']);
  assert.equal(context.editscriptstate, null);
  assert.match(sourceArea.value, /Work & notes/);
  context.stepScriptButton();
  assert.equal(context.editscriptstate, prepared[4]);
  assert.deepEqual(prepared[4].activity, ['stop', 'step']);
});

test('已移除的脚本运行器忽略待处理的对话框和响应回调', async () => {
  const { context, element } = await legacyRenderingFixture();
  const runnerSource = await readFile(new URL('../../web/amt-script-0.2.0.js', import.meta.url), 'utf8');
  const timers = [];
  Object.assign(context, { window: context, atob, btoa, clearInterval: () => {},
    setInterval: (callback) => { timers.push(callback); return timers.length; }, rstr_md5: () => '' });
  runInNewContext(compileLegacyScriptRunner(runnerSource), context);

  element('scriptarea').value = '# Normal notes';
  context.resetScriptButton();
  const runner = context.editscriptstate;
  assert.ok(runner);
  const timer = () => runner.step();
  context.setDialogMode(11, 'Normal notes', 3, runner.xxStepDialogOk, null, runner);
  context.script_clearEditorRunner();
  assert.equal(context.xxdialogTag, undefined);
  runner.xxStepDialogOk(1);
  runner.xxWsmanReturn(null, 'device', {}, 200);
  runner.xxSignWithDummyCaReturn(new Uint8Array());
  runner.reset();
  runner.start(100);
  timer();
  assert.equal(runner.state, 0);
  assert.equal(runner.variables.DialogSelect, undefined);
  assert.equal(runner.variables.device, undefined);
  assert.equal(runner.variables.signed_cert, undefined);
  assert.deepEqual(timers, []);
});

test('高级页将远程服务器和定时唤醒名称按原文显示', async () => {
  const { context, element } = await legacyRenderingFixture();
  const name = `运维 & "南区" < 2 '号'`;
  const escaped = '运维 &amp; &quot;南区&quot; &lt; 2 &apos;号&apos;';
  const remote = { AccessInfo: name, Port: 443, Name: 'Remote 1' };
  Object.assign(context, {
    amtversion: 12, xxAccountAdminName: 'fixture',
    xxCiraServers: [remote],
    xxRemoteAccessCredentiaLinks: [],
    xxRemoteAccess: { AMT_RemoteAccessPolicyRule: { responses: [] } },
    xxEnvironementDetection: { DetectionStrings: [] },
    xxUserInitiatedCira: { EnabledState: 32768 },
    xxPolicies: { User: [remote], Alert: [], Periodic: [] },
  });
  context.updateRemoteAccess();
  assert.ok(element('id_TableRemoteAccess').innerHTML.includes(`<b>${escaped}</b>:443`));
  assert.ok(element('id_TableRemoteAccess').innerHTML.includes(`&diams; ${escaped}</a>`));
  context.editMpsPolicy('User');
  assert.ok(element('id_dialogOptions').innerHTML.includes(`<option value=0 selected>${escaped}`));
  context.xxdialogMode = 0;
  context.showServerDetails(0);
  assert.ok(element('id_dialogOptions').innerHTML.includes(`title="${escaped}">${escaped}</b>`));
  assert.equal(remote.AccessInfo, name);

  const alarm = { ElementName: name, StartTime: { Datetime: '2026-12-01T12:00:00Z' } };
  context.amtstack = { Enum: (object, callback) => callback(null, object, [alarm], 200) };
  context.PullAlarms();
  assert.ok(element('id_TableAlarm').innerHTML.includes(`<b>${escaped}</b>`));
  context.xxdialogMode = 0;
  context.showAlertDetails(0);
  assert.equal(element('id_dialogtitle').innerHTML, `Alarm ${escaped}`);
  assert.ok(element('id_dialogOptions').innerHTML.includes(`title="${escaped}">${escaped}</b>`));
  assert.equal(alarm.ElementName, name);
  context.xxdialogMode = 0;
  context.showAddAlarm(0);
  assert.equal(element('d25alarm_name').value, name);
});

test('高级页转义订阅显示内容和有引号的属性，名称编辑仍使用原值', async () => {
  const { context, element } = await legacyRenderingFixture();
  const label = '运维 &amp; "事件"';
  const escaped = '运维 &amp;amp; &quot;事件&quot;';
  context.processEventSubscriptions1(null, null, {
    CIM_ListenerDestination: { status: 200, responses: [{ Name: 'listener-1', Destination: label, DeliveryMode: 2 }] },
    CIM_FilterCollectionSubscription: { status: 200, responses: [{
      Filter: subscriptionReference('InstanceID', `Intel(r) ${label}`),
      Handler: subscriptionReference('Name', 'listener-1'),
    }] },
  }, 200);
  assert.ok(element('id_TableEventSubscriptions').innerHTML.includes(
    `title="Intel® ${escaped} - ${escaped}"><b>Intel® ${escaped}</b> - ${escaped}`));
  context.showSubscriptionDetails(0);
  assert.ok(element('id_dialogOptions').innerHTML.includes(`title="${escaped}">${escaped}</b>`));

  context.xxdialogMode = 0;
  context.subscriptionsFilters = [{ InstanceID: label, CollectionName: 'Event Filter ' + label }];
  element('suburl').value = 'https://example.invalid/';
  element('subauth').value = '0';
  context.newSubscriptionButton();
  assert.ok(element('id_dialogOptions').innerHTML.includes(`<option value="${escaped}">${escaped}</option>`));

  context.xxdialogMode = 0;
  context.amtsysstate = { AMT_GeneralSettings: { response: { HostName: label, DomainName: 'example.invalid' } } };
  context.showEditNameDlg(1);
  assert.equal(element('d11name').value, `${label}.example.invalid`);
});

function subscriptionReference(name, value) {
  return { ReferenceParameters: { SelectorSet: { Selector: { '@Name': name, Value: value } } } };
}

test('订阅列表按命名引用关联，缺失或过期的记录不能删除', async () => {
  const { context, element } = await legacyRenderingFixture();
  const removed = [];
  context.xxAccountAdminName = 'fixture';
  context.amtstack = { UnSubscribe: (object, callback, tag, priority, selectors) => removed.push(selectors) };
  const listings = {
    CIM_ListenerDestination: { status: 200, responses: [
      { Name: 'listener-2', Destination: 'Second', DeliveryMode: 2 },
      { Name: 'listener-1', Destination: 'First', DeliveryMode: 3 },
      { Name: 'listener-3', Destination: 'Third', DeliveryMode: 2 },
      { Name: 'listener-4', Destination: 'Fourth', DeliveryMode: 2 },
      { Name: 'listener-4', Destination: 'Fourth again', DeliveryMode: 2 },
    ] },
    CIM_FilterCollectionSubscription: { status: 200, responses: [
      { Handler: subscriptionReference('Name', 'listener-1'), Filter: subscriptionReference('InstanceID', 'first-filter') },
      { Handler: subscriptionReference('Name', 'listener-2'), Filter: subscriptionReference('InstanceID', 'second-filter') },
      { Handler: subscriptionReference('Name', 'listener-3') },
      { Filter: subscriptionReference('InstanceID', 'unmatched-filter') },
      { Handler: subscriptionReference('Name', 'listener-4'), Filter: subscriptionReference('InstanceID', 'ambiguous-filter') },
    ] },
  };
  context.processEventSubscriptions1(null, null, listings, 200);
  const rows = element('id_TableEventSubscriptions').innerHTML;
  assert.match(rows, /<b>first-filter<\/b> - First/);
  assert.match(rows, /<b>second-filter<\/b> - Second/);
  assert.match(rows, /<b>unmatched-filter<\/b> - Unknown/);
  assert.match(rows, /<b>Unknown<\/b> - Third/);
  assert.match(rows, /<b>ambiguous-filter<\/b> - Unknown/);
  for (const row of [2, 3, 4]) {
    context.xxdialogMode = 0;
    context.showSubscriptionDetails(row);
    assert.equal(context.xxdialogButtons, 1);
    context.deleteSubscriptionButton(2, context.xxdialogTag);
  }
  assert.deepEqual(removed, []);

  context.xxdialogMode = 0;
  context.showSubscriptionDetails(0);
  assert.equal(context.xxdialogButtons, 5);
  const selected = context.xxdialogTag;
  context.deleteSubscriptionButton(2, selected);
  assert.equal(removed.length, 1);
  assert.match(removed[0].Filter, /Name="InstanceID">first-filter<\/w:Selector>/);
  assert.match(removed[0].Handler, /Name="Name">listener-1<\/w:Selector>/);

  context.xxdialogMode = 0;
  context.showSubscriptionDetails(1);
  assert.equal(context.xxdialogButtons, 5);
  context.deleteSubscriptionButton(2, context.xxdialogTag);
  assert.equal(removed.length, 2);
  assert.match(removed[1].Filter, /Name="InstanceID">second-filter<\/w:Selector>/);
  assert.match(removed[1].Handler, /Name="Name">listener-2<\/w:Selector>/);

  context.processEventSubscriptions1(null, null, { CIM_ListenerDestination: listings.CIM_ListenerDestination }, 400);
  assert.match(element('id_TableEventSubscriptions').innerHTML, /<b>Unknown<\/b> - First/);
  context.deleteSubscriptionButton(2, selected);
  assert.equal(removed.length, 2);
});

test('固件错误按纯文本显示，缺失或无效的回复显示操作失败', async () => {
  const { context, element } = await legacyRenderingFixture();
  const message = '运维 &amp; "提交" < 2';
  let refreshes = 0;
  context.PullRemoteAccess = () => { refreshes++; };
  context.editEnvironmentDetectionDlg2(null, null, { Body: { ReturnValueStr: message } }, 200);
  assert.equal(element('id_dialogMessage').textContent, message);
  assert.equal(element('id_dialogMessage').innerHTML, undefined);
  context.editEnvironmentDetectionDlg2(null, null, { Body: { ReturnValue: false, ReturnValueStr: 5 } }, 200);
  assert.match(element('id_dialogMessage').textContent, /Unable to update environment detection/);
  context.editEnvironmentDetectionDlg2(null, null, null, 200);
  assert.match(element('id_dialogMessage').textContent, /Unable to update environment detection/);
  context.editEnvironmentDetectionDlg2(null, null, { Body: 'unexpected body' }, 200);
  assert.match(element('id_dialogMessage').textContent, /Unable to update environment detection/);
  assert.equal(refreshes, 0);
  context.editEnvironmentDetectionDlg2(null, null, { Body: { DetectionStrings: 'example.invalid' } }, 200);
  assert.equal(refreshes, 1);

  const fault = { Header: { WsmanError: message } };
  context.AddRemoteAccessProxyOk2(null, null, fault, 400);
  assert.equal(element('id_dialogMessage').textContent, message);
  context.certificateAdded(null, null, { Body: { ReturnValue: [] } }, 200);
  assert.match(element('id_dialogMessage').textContent, /Unable to add the certificate/);
  context.setTlsSecurityResponse2(null, null, { Body: { ReturnValueStr: message } }, 200);
  assert.equal(element('id_dialogMessage').textContent, message);
});

test('拖入文件名只作为属性值显示，操作继续使用原始文件', async () => {
  const { context, element } = await legacyRenderingFixture();
  const filename = '运维 & "证书".pem';
  const escaped = '运维 &amp; &quot;证书&quot;.pem';
  const file = { name: filename };
  context.xxAccountAdminName = 'fixture';
  context.getInputElement = (id) => id === 'certopen' ? null : element(id);
  for (const openDialog of [context.addCertButton, context.issueCertButton]) {
    context.xxdialogMode = 0;
    openDialog([file]);
    assert.ok(element('id_dialogOptions').innerHTML.includes(`value="${escaped}"`));
    assert.equal(context.xxDragDropCertFiles[0], file);
  }
  context.xxdialogMode = 0;
  context.UploadToStorage(file, filename);
  assert.ok(element('id_dialogOptions').innerHTML.includes(`value="${escaped}"`));
  assert.equal(context.xxdialogTag, file);
});

test('外置事件绑定只解析已登记的界面动作和参数', () => {
  const event = { type: 'click' };
  const element = {};
  const calls = [];
  const target = {
    showIPv6AddrDlg: (...args) => calls.push(args),
    script_fondrop: (...args) => calls.push(args),
    PullUserInfo: () => calls.push(['users']),
    refreshButtons: (...args) => calls.push(args),
    other: () => assert.fail('Unexpected action'),
  };
  dispatchLegacyAction('showIPv6AddrDlg(1,"2001:db8::1, 64")', event, element, target);
  dispatchLegacyAction('script_fondrop(event,this)', event, element, target);
  dispatchLegacyAction('refreshButtons(false);xxAccountFetch=999;PullUserInfo()', event, element, target);
  dispatchLegacyAction('other()', event, element, target);
  dispatchLegacyAction('showIPv6AddrDlg(other())', event, element, target);
  assert.deepEqual(calls, [[1, '2001:db8::1, 64'], [event, element], [false], ['users']]);
  assert.equal(target.xxAccountFetch, 999);
});

test('高级面板只上报可见时的真实交互，每分钟最多一次', async () => {
  let time = 0;
  let status = 204;
  const listeners = new Map();
  const requests = [];
  const document = {
    visibilityState: 'visible',
    addEventListener: (type, listener, options) => listeners.set(type, { listener, options }),
  };
  const activity = trackLegacyActivity(document, {
    now: () => time,
    request: async (url, options) => {
      requests.push({ url, options });
      return { status };
    },
  });
  const interact = async (type, isTrusted = true) => {
    const { listener, options } = listeners.get(type);
    assert.equal(options.capture, true);
    assert.equal(options.passive, true);
    if (!options.signal.aborted) {
      await listener({
        isTrusted,
        get key() { assert.fail('不应读取按键值'); },
        get target() { assert.fail('不应读取控件或输入'); },
      });
    }
  };
  await interact('pointerdown');
  activity.start('test-csrf');
  await interact('keydown', false);
  document.visibilityState = 'hidden';
  await interact('wheel');
  assert.equal(requests.length, 0);

  document.visibilityState = 'visible';
  await interact('keydown');
  assert.equal(requests[0].url, '/api/session/touch');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.credentials, 'same-origin');
  assert.deepEqual(requests[0].options.headers, { 'X-CSRF-Token': 'test-csrf' });
  assert.equal(requests[0].options.body, undefined);
  time = 59_999;
  await interact('pointerdown');
  assert.equal(requests.length, 1);

  time = 60_000;
  status = 401;
  await interact('wheel');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].options.signal.aborted, true);
  time = 120_000;
  await interact('keydown');
  assert.equal(requests.length, 2);
  activity.stop();
});

test('生成的高级页处理单次超时时保留队列，认证失败仍关闭', async () => {
  const { script } = compileLegacy(await readFile(new URL('../../web/index.html', import.meta.url), 'utf8'));
  const messages = [];
  const context = {
    document: { currentScript: { src: '/legacy/assets/fixture/legacy-console.js' } },
    QH: (...args) => messages.push(args),
    QS: () => ({}),
  };
  runInNewContext(script, context);
  const cancelled = [];
  const panels = [];
  context.setDialogMode = () => {};
  context.go = (panel) => panels.push(panel);
  context.wsstack = { comm: { FailAllError: 0 } };
  context.amtstack = { CancelAllQueries: (status) => cancelled.push(status) };

  assert.equal(context.errcheck(504, context.amtstack), true);
  assert.equal(context.wsstack.comm.FailAllError, 0);
  assert.deepEqual(cancelled, []);
  assert.deepEqual(panels, []);
  assert.deepEqual(messages, []);
  assert.equal(context.errcheck(200, context.amtstack), false);

  assert.equal(context.errcheck(401, context.amtstack), true);
  assert.equal(context.wsstack.comm.FailAllError, 999);
  assert.deepEqual(cancelled, [999]);
  assert.deepEqual(panels, [100]);
});

test('传输只编码 SOAP 或固定 AMT 存储资源，保留文件字节', () => {
  assert.deepEqual(legacyFrame('<Envelope/>'), { body: '<Envelope/>' });
  assert.deepEqual(legacyFrame('', '/amt-storage/', 'GET'), { storage: { operation: 'list', segments: [] } });
  assert.deepEqual(legacyFrame('', '/amt-storage/Vendor/App/readme.txt', 'GET'), {
    storage: { operation: 'read', segments: ['Vendor', 'App', 'readme.txt'] },
  });
  assert.deepEqual(legacyFrame('\x00\xff', '/amt-storage/Vendor/App/file?append=', 'PUT'), {
    storage: { operation: 'write', segments: ['Vendor', 'App', 'file'], append: true, data: 'AP8=' },
  });
  assert.deepEqual(legacyFrame('', '/amt-storage/index.htm', 'GET'), {
    storage: { operation: 'read', segments: ['index.htm'] },
  });
  assert.equal(legacyFrame('', '/amt-storage/index.htm', 'PUT'), null);
  assert.equal(legacyFrame('', '/amt-storage/Vendor/App', 'DELETE'), null);
  assert.equal(legacyFrame('', '/amt-storage/Vendor/../readme.txt', 'GET'), null);
  assert.equal(legacyFrame('', '/amt-storage/Vendor/App/file?x=&append=', 'PUT'), null);
  assert.equal(legacyFrame('', '/wsman', 'GET'), null);

  const flat = parseStorageListing(JSON.stringify({ content: [
    { vendor: 'Demo', app: 'App', name: 'test.dat', size: '411' },
    { vendor: 'Demo', app: '..', name: 'ignored.dat', size: 5 },
    { vendor: 'Demo', app: 'App', name: 'ignored.dat', size: 'unknown' },
    { vendor: '__proto__', app: 'App', name: 'test.dat', size: 10 },
  ] }));
  assert.equal(Object.getPrototypeOf(flat), null);
  assert.equal(flat.Demo.App['test.dat'].size, 411);
  assert.equal(flat.Demo.App['ignored.dat'], undefined);
  assert.equal(flat.__proto__.App['test.dat'].size, 10);
  const tree = parseStorageListing('{"content":{"index.htm":{"size":6},"Demo":{"App":{"notes.txt":{"size":33}}}}}');
  assert.equal(tree['']['']['index.htm'].size, 6);
  assert.equal(tree.Demo.App['notes.txt'].size, 33);
});

test('高级连接用同源短时票据串行查询，管理员断开后不会重连', async () => {
  const requests = [];
  const sockets = [];
  const results = [];
  const sessionTokens = [];
  let timeouts = 0;
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 0;
    sent = [];
    constructor(url) { super(); this.url = url; sockets.push(this); }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
    send(text) { this.sent.push(JSON.parse(text)); }
    receive(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
    close(code = 1000) {
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code }));
    }
  }
  const closeMessages = [];
  const comm = createLegacyComm({
    deviceId: 'fake-amt', origin: 'https://console.example.invalid', Socket: FakeSocket,
    onClosed: (message) => closeMessages.push(message),
    onSession: (csrfToken) => sessionTokens.push(csrfToken),
    onTimeout: () => { timeouts++; },
    request: async (url, options) => {
      requests.push({ url, options });
      return url === '/api/session' ? Response.json({ csrfToken: 'test-csrf' }) : Response.json({ ticket: 'test-ticket' });
    },
  });
  const onResult = (...args) => results.push(args);
  comm.PerformAjax('<Envelope/>', onResult, 'soap');
  comm.PerformAjax('<Envelope/>', onResult, 'timeout');
  comm.PerformAjax('', onResult, 'file', 0, '/amt-storage/Vendor/App/file', 'GET');
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].options.headers['X-CSRF-Token'], 'test-csrf');
  assert.deepEqual(JSON.parse(requests[1].options.body), { deviceId: 'fake-amt', kind: 'advanced' });
  assert.equal(sockets[0].url, 'wss://console.example.invalid/api/stream?ticket=test-ticket');
  assert.deepEqual(sessionTokens, []);
  const socket = sockets[0];
  socket.open();
  assert.deepEqual(sessionTokens, ['test-csrf']);
  assert.deepEqual(socket.sent, [{ body: '<Envelope/>' }]);
  socket.receive({ status: 200, body: '<Reply/>', amtVersion: '12.0.0' });
  assert.equal(comm.amtVersion, '12.0.0');
  assert.equal(socket.sent.length, 2);
  socket.receive({ status: 504, body: '' });
  await setImmediate();
  assert.equal(timeouts, 1);
  assert.equal(comm.FailAllError, 0);
  assert.equal(socket.sent.length, 3);
  socket.receive({ status: 200, body: 'AP8=' });
  assert.deepEqual(results, [['<Reply/>', 200, 'soap'], [null, 504, 'timeout'], ['\x00\xff', 200, 'file']]);
  socket.close(4423);
  comm.PerformAjax('<Envelope/>', onResult, 'closed');
  await setImmediate();
  assert.equal(sockets.length, 1);
  assert.deepEqual(closeMessages, ['管理员已断开这条连接。']);
});
