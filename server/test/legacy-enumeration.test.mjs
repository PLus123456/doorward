import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildLegacy } from '../../tools/build-legacy.mjs';

function stubStack(createStack) {
  const pending = [];
  const wsman = {
    comm: { PendingAjax: pending, ActiveAjaxCount: 0 },
    ExecEnum(resource, callback, tag, priority) {
      pending.push({ method: 'Enumerate', resource, callback, tag, priority });
    },
    ExecPull(resource, cursor, callback) {
      pending.push({ method: 'Pull', resource, cursor, callback });
    },
  };
  const stack = createStack(wsman);
  assert.equal(stack.MaxEnumerationPages, 64);
  assert.equal(stack.MaxEnumerationItems, 4096);
  stack.MaxEnumerationPages = 3;
  stack.MaxEnumerationItems = 3;
  return {
    stack, pending,
    respond(method, body) {
      const request = pending.shift();
      assert.equal(request?.method, method);
      // 设备可以省略响应的 ResourceURI，续页仍须使用发起的资源类。
      request.callback(wsman, undefined, { Header: { Method: method + 'Response' }, Body: body }, 200, request.tag);
    },
    idle() {
      assert.equal(pending.length, 0);
      assert.equal(stack.ActiveEnumsCount, 0);
      assert.equal(stack.PendingEnums.length, 0);
      assert.equal(stack.PendingBatchOperations, 0);
      assert.equal(stack.GetPendingActions(), 0);
    },
  };
}

test('发布版高级客户端限制每次枚举，同时保留正常分页和队列', async t => {
  const output = await mkdtemp(join(tmpdir(), 'amt-legacy-enum-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  await buildLegacy({ output });
  const index = await readFile(join(output, 'index.html'), 'utf8');
  const asset = index.match(/src="(assets\/[0-9a-f]{64}\/amt-0\.2\.0\.js)"/)?.[1];
  assert.ok(asset);
  const script = await readFile(join(output, asset), 'utf8');
  const createStack = runInNewContext(script + '\nAmtStackCreateService;');

  await t.test('同一游标有记录时可继续，最后一页在预算边界正常完成', () => {
    const { stack, pending, respond, idle } = stubStack(createStack);
    const result = [];
    stack.BatchEnum('hardware', ['CIM_Processor'], (_stack, name, rows, status, tag) => {
      result.push({ name, status, tag, items: Array.from(rows.CIM_Processor.responses, item => item.Name) });
    }, 'fixture');
    respond('Enumerate', { EnumerationContext: 1 });
    assert.equal(pending[0].resource, stack.CompleteName('CIM_Processor'));
    assert.equal(pending[0].cursor, '1');
    respond('Pull', { EnumerationContext: 1, Items: { CIM_Processor: [{ Name: '甲' }, { Name: '乙' }] } });
    assert.equal(pending[0].resource, stack.CompleteName('CIM_Processor'));
    assert.equal(pending[0].cursor, '1');
    respond('Pull', { EndOfSequence: '', Items: { CIM_Processor: { Name: '丙' } } });
    assert.deepEqual(result, [{ name: 'hardware', status: 200, tag: 'fixture', items: ['甲', '乙', '丙'] }]);
    idle();
  });

  await t.test('小分页预算用尽后返回旧版错误，队列中的查询和后续请求仍完成', () => {
    const { stack, pending, respond, idle } = stubStack(createStack);
    const result = [];
    stack.BatchEnum('inventory', ['CIM_Processor', 'CIM_PhysicalMemory'], (_stack, name, rows, status, tag) => {
      result.push([name, status, tag, rows.CIM_Processor.status, rows.CIM_Processor.responses,
        rows.CIM_PhysicalMemory.responses[0].Name]);
    }, 'fixture', undefined, 1);
    assert.equal(stack.PendingEnums.length, 1);
    respond('Enumerate', { EnumerationContext: 'page-1' });
    respond('Pull', { Items: '', EnumerationContext: 'page-2' });
    respond('Pull', { Items: '', EnumerationContext: 'page-3' });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].resource, stack.CompleteName('CIM_PhysicalMemory'));
    assert.equal(pending[0].priority, 1);
    respond('Enumerate', { Items: { CIM_PhysicalMemory: { Name: '内存甲' } } });
    assert.deepEqual(result, [['inventory', 604, 'fixture', 604, null, '内存甲']]);
    idle();

    const following = [];
    stack.Enum('CIM_Processor', (_stack, name, items, status) => following.push([name, items.length, status]));
    respond('Enumerate', { EndOfSequence: '' });
    assert.deepEqual(following, [['CIM_Processor', 0, 200]]);
    idle();
  });

  await t.test('空页沿用同一游标时结束，项数超限时整次枚举失败', () => {
    const { stack, respond, idle } = stubStack(createStack);
    const results = [];
    const remember = (_stack, name, items, status) => results.push([name, items, status]);
    stack.Enum('CIM_Processor', remember);
    respond('Enumerate', { EnumerationContext: 'processor' });
    respond('Pull', { EnumerationContext: 'processor', Items: '' });
    assert.deepEqual(results, [['CIM_Processor', null, 604]]);
    idle();

    stack.Enum('CIM_PhysicalMemory', remember);
    respond('Enumerate', { EnumerationContext: 'memory', Items: { CIM_PhysicalMemory: [{ Name: '甲' }, { Name: '乙' }] } });
    respond('Pull', { EndOfSequence: '', Items: { CIM_PhysicalMemory: [{ Name: '丙' }, { Name: '丁' }] } });
    assert.deepEqual(results, [['CIM_Processor', null, 604], ['CIM_PhysicalMemory', null, 604]]);
    idle();
  });
});
