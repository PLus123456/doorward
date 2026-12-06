import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { compileLegacy, compileLegacyScriptRunner } from '../../tools/legacy/compiler.mjs';

test('发布版脚本对话框保留文本与换行，确认和取消后恢复脚本', async () => {
  const [common, amtStack, page, runnerSource] = await Promise.all(
    ['common-0.0.1.js', 'amt-0.2.0.js', 'index.html', 'amt-script-0.2.0.js'].map(name =>
      readFile(new URL(`../../web/${name}`, import.meta.url), 'utf8')),
  );
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        style: {},
        replaceChildren(child) { this.child = child; },
      });
    }
    return elements.get(id);
  }
  const context = {
    document: {
      currentScript: { src: '/legacy/assets/legacy-console.js' },
      createElement: () => ({ style: {} }),
      getElementById: element,
    },
    window: { atob, btoa },
    legacyPage: { eventPrefix: 'fixture:' },
  };
  runInNewContext([common, amtStack, compileLegacy(page).script, compileLegacyScriptRunner(runnerSource)].join('\n'), context);

  const script = context.script_compile('dialog title content 11\nset finished 1');
  const title = '设备 “南区” & 机房\n确认';
  const content = '当前温度 < 32 °C\r\n状态正常';
  for (const button of [1, 0]) {
    const runner = context.script_setup(script, { title, content });
    runner.step();
    assert.equal(runner.state, 2);
    assert.equal(runner.dialog, true);
    assert.equal(element('dialog11').style.display, '');
    assert.equal(element('idx_dlgOkButton').style.display, '');
    assert.equal(element('idx_dlgCancelButton').style.display, '');
    assert.equal(element('idx_dlgDeleteButton').style.display, 'none');
    for (const [id, value] of [['id_dialogtitle', title], ['id_dialogOptions', content]]) {
      const container = element(id);
      assert.equal(container.innerHTML, undefined);
      assert.equal(container.child.textContent, value);
      assert.equal(container.child.style.whiteSpace, 'pre-wrap');
    }
    context.dialogclose(button);
    assert.equal(runner.dialog, false);
    assert.equal(runner.variables.DialogSelect, button);
    runner.step();
    assert.equal(runner.variables.finished, 1);
  }
});
