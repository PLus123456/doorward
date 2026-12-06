import assert from 'node:assert/strict';
import test from 'node:test';
import { AmtError } from '../amt/transport.mjs';
import { createDeviceStatus } from '../devices-status.mjs';

const fast = {
  powerState: 'on', amtVersion: '12.0.94', powerCapabilities: { requestedStates: [8, 10] },
};
const full = {
  ...fast, overview: { model: '测试型号' }, overviewError: null,
  powerCapabilities: { ...fast.powerCapabilities, bios: true, media: true },
};

function fixture(t, probe) {
  let row = { id: 'fixture', connectionRevision: 'first' };
  let time = 50_000;
  const pauses = [];
  const events = [];
  const status = createDeviceStatus({
    find: () => row, list: () => [row], client: { probe }, now: () => time,
    storeAuthenticationPause(saved, paused) {
      pauses.push([saved.connectionRevision, paused]);
      row = { ...row, authProbePaused: paused };
    },
    onAuthenticationRejected: id => events.push(id),
  });
  t.after(() => status.close());
  return {
    status, get row() { return row; }, pauses, events,
    setTime(value) { time = value; },
    replaceCredentials() {
      status.clear(row.id);
      row = { id: row.id, connectionRevision: 'second' };
    },
  };
}

test('完整概览等待同设备的后台快查，合并并发请求并保留上次完整的能力', async t => {
  const scopes = [];
  let finishFast;
  const firstFast = new Promise(resolve => { finishFast = resolve; });
  const { status, row, setTime } = fixture(t, (_reference, { powerOnly }) => {
    scopes.push(powerOnly);
    if (scopes.length === 1) return firstFast;
    return powerOnly ? { ...fast, powerState: 'off', powerCapabilities: { requestedStates: undefined } } : full;
  });
  const background = status.refresh(row, { powerOnly: true });
  const overview = status.refresh(row);
  const secondOverview = status.refresh(row);
  assert.deepEqual(scopes, [true]);
  finishFast(fast);
  assert.equal((await background).overview, null);
  assert.deepEqual((await overview).overview, full.overview);
  assert.deepEqual((await secondOverview).overview, full.overview);
  assert.deepEqual(scopes, [true, false]);
  assert.equal(status.needsOverview(row), false);

  setTime(79_000);
  const update = await status.refresh(row, { powerOnly: true });
  assert.equal(update.power.state, 'off');
  assert.deepEqual(update.overview, full.overview);
  assert.deepEqual(update.powerCapabilities, full.powerCapabilities);
  assert.equal(status.needsOverview(row), false);
  setTime(80_000);
  assert.equal(status.needsOverview(row), true);
});

test('正在进行的旧探测收到凭据拒绝时不暂停新凭据', async t => {
  let failOld;
  const oldResult = new Promise((_resolve, reject) => { failOld = reject; });
  const harness = fixture(t, reference => reference.revision === 'first' ? oldResult : full);
  const { status, pauses, events } = harness;
  const old = status.refresh(harness.row, { powerOnly: true });
  harness.replaceCredentials();
  assert.equal((await status.refresh(harness.row)).reachable, true);
  failOld(new AmtError('amt_auth_failed'));
  assert.equal((await old).error.code, 'amt_auth_failed');
  assert.equal(status.authenticationError(harness.row), null);
  assert.equal(status.current(harness.row).reachable, true);
  assert.deepEqual(pauses, []);
  assert.deepEqual(events, []);
});

test('手动测试成功后，同一份凭据更早发出的请求不能重新触发暂停', async t => {
  const harness = fixture(t, () => full);
  const { status, pauses, events } = harness;
  const oldAttempt = status.reference(harness.row);
  status.rejectAuthentication(harness.row, oldAttempt.authGeneration);
  assert.equal(status.authenticationError(harness.row).code, 'amt_auth_failed');

  assert.equal((await status.refresh(harness.row, { retryAuthentication: true })).reachable, true);
  const newAttempt = status.reference(harness.row);
  assert.equal(newAttempt.revision, oldAttempt.revision);
  assert.ok(newAttempt.authGeneration > oldAttempt.authGeneration);
  status.rejectAuthentication(harness.row, oldAttempt.authGeneration);
  assert.equal(status.authenticationError(harness.row), null);
  assert.deepEqual(events, ['fixture']);
  assert.deepEqual(pauses, [['first', true], ['first', false]]);

  status.rejectAuthentication(harness.row, newAttempt.authGeneration);
  assert.equal(status.authenticationError(harness.row).code, 'amt_auth_failed');
  assert.deepEqual(events, ['fixture', 'fixture']);
});
