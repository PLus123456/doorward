import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildLegacy } from '../../tools/build-legacy.mjs';

test('高级页构建版脚本只访问自有数据并在有限步骤内展开文本', async t => {
  const output = await mkdtemp(join(tmpdir(), 'amt-legacy-vars-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  await buildLegacy({ output });
  const index = await readFile(join(output, 'index.html'), 'utf8');
  const assets = index.match(/src="(assets\/[0-9a-f]{64})\/amt-script-0\.2\.0\.js"/)?.[1];
  assert.ok(assets);
  const scripts = await Promise.all(
    ['common-0.0.1.js', 'amt-0.2.0.js', 'legacy-console.js', 'amt-script-0.2.0.js'].map(name =>
      readFile(join(output, assets, name), 'utf8')),
  );
  const context = {
    document: {
      currentScript: { src: '/legacy/assets/legacy-console.js' },
      getElementById: () => ({ style: {} }),
    },
    window: { atob, btoa },
    legacyPage: { eventPrefix: 'fixture:' },
  };
  runInNewContext(scripts.join('\n'), context);

  function runner(lines, variables) {
    const script = context.script_compile(lines.join('\n'));
    assert.ok(script);
    return context.script_setup(script, variables);
  }

  await t.test('只读取自有数据，支持数组下标和临时数值', () => {
    let getterCalls = 0;
    let setterCalls = 0;
    const defaults = {
      common: '默认显示',
      set note(_value) { setterCalls++; },
    };
    const profile = Object.assign(Object.create(defaults), { active: true });
    Object.defineProperty(profile, 'computed', {
      enumerable: true,
      get() { getterCalls++; return '计算值'; },
    });
    const variables = Object.assign(Object.create({ fallback: '备用' }), {
      profile, rows: [{ title: '第一项' }, { title: '第二项' }], selected: 1,
    });
    const run = runner([
      'set rows.{selected}.title "更新后的第二项"',
      'set label rows.{selected}.title',
      'set rows.{selected}.count 7',
      'set count rows.{selected}.count',
    ], variables);
    assert.equal(Object.getPrototypeOf(run.variables), null);
    assert.equal(run.getVar('fallback'), undefined);
    assert.equal(run.getVar('profile.common'), undefined);
    assert.equal(run.getVar('profile.computed'), undefined);
    assert.equal(run.setVar('profile.computed', '普通输入'), false);
    assert.equal(run.setVar('profile.note', '自有备注'), true);
    assert.equal(run.getVar('profile.note'), '自有备注');
    assert.equal(getterCalls, 0);
    assert.equal(setterCalls, 0);
    for (let i = 0; i < 4; i++) run.step();
    assert.equal(run.state, 0);
    assert.equal(run.getVar('label'), '更新后的第二项');
    assert.equal(run.getVar('count'), 7);
    assert.equal(run.getVar('rows.0.title'), '第一项');
    assert.equal(run.getVar('rows.length'), 2);
    assert.equal(run.getVar('_exception'), undefined);
  });

  await t.test('保留未配对的花括号及普通文案，继续执行下一条指令', () => {
    const run = runner([
      'print "未闭合的花括号 {保留为文案"',
      'print "表单 {labels.{selected}}，备注 {备注由用户填写}"',
      'print "收到：{message}"',
      'set complete 1',
    ], { labels: ['编号一', '编号二'], selected: 1, message: '说明 {稍后填写}' });
    const printed = [];
    run.onConsole = value => printed.push(value);
    for (let i = 0; i < 4; i++) run.step();
    assert.equal(run.state, 0);
    assert.equal(run.getVar('complete'), 1);
    assert.deepEqual(printed, [
      '未闭合的花括号 {保留为文案',
      '表单 编号二，备注 {备注由用户填写}',
      '收到：说明 {稍后填写}',
    ]);
  });

  await t.test('脚本可读取正常的 WS-Man 桩响应及其数组成员', () => {
    const run = runner([
      'split query "CIM_TemperatureSensor"',
      'wsbatchenum "sample" query',
      'set measured sample.CIM_TemperatureSensor.responses.0.Reading',
    ], {});
    let calls = 0;
    run.amtstack = {
      BatchEnum(name, query, callback, tag) {
        calls++;
        assert.deepEqual(Array.from(query), ['CIM_TemperatureSensor']);
        assert.equal(name, 'sample');
        assert.equal(tag, run);
        callback(this, name, { CIM_TemperatureSensor: { responses: [{ Reading: 34 }] } }, 200);
      },
    };
    for (let i = 0; i < 3; i++) run.step();
    assert.equal(calls, 1);
    assert.equal(run.state, 0);
    assert.equal(run.getVar('measured'), 34);
    assert.equal(run.getVar('wsman_result'), 200);
    assert.equal(run.getVar('_exception'), undefined);
  });
});
