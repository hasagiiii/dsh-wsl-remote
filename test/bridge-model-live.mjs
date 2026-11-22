import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WslBridge } from '../lib/bridge/bridge.js';
import { compatibleProjectionFrames, baselineFrames } from '../lib/bridge/merge.js';

function fixture() {
  return new WslBridge({
    logger: { info() {}, warn() {} },
    hosts: { distros: () => [], loadOrder: () => [], subscribe: () => () => {} },
    windows: { knows: async () => true, workspaces: () => ({ workspaces: [], sessions: [] }) },
  });
}

test('legacy remote updates do not interrupt subsequent Windows model updates', async () => {
  const bridge = fixture();
  const abort = new AbortController();
  let releaseLocal;
  const localReady = new Promise(resolve => { releaseLocal = resolve; });
  const changed = { type: 'projection', sessionId: 's', changes: [{ key: 'model', val: { provider: 'p', model: 'new' } }], seq: 2 };
  async function* source() {
    yield { type: 'baseline', value: { projections: {} } };
    await localReady;
    yield changed;
    await new Promise(resolve => abort.signal.addEventListener('abort', resolve, { once: true }));
  }
  const stream = bridge.mergedControl(source(), abort.signal);
  try {
    assert.equal((await stream.next()).value.type, 'baseline');
    bridge.emit('projection', { type: 'projection', sessionId: 'remote', key: 'model', value: 'remote-model', seq: 1 });
    const remote = (await stream.next()).value;
    // rc.5 SessionsManager.handleControlFrame iterates changes for EVERY host.
    const values = {};
    for (const change of remote.changes) values[change.key] = change.val;
    assert.equal(values.model, 'remote-model');
    assert.equal(remote.value, 'remote-model', 'older clients retain the legacy fields');
    // Malformed remote updates must not poison the shared control stream.
    bridge.emit('projection', { type: 'projection', sessionId: 'bad', changes: [null, {}], seq: 2 });
    bridge.emit('projection', null);
    releaseLocal();
    assert.deepEqual((await stream.next()).value, changed, 'Windows frame stays unchanged after remote frames');
  } finally {
    releaseLocal();
    abort.abort();
    await bridge.stop();
    await stream.return();
  }
});

test('batched remote changes and reconnect baselines serve old and new clients', () => {
  const changes = [{ key: 'model', val: 'new' }, { key: 'title', val: 'title' }];
  const frames = compatibleProjectionFrames({ type: 'projection', sessionId: 'remote', seq: 7, changes });
  assert.deepEqual(frames.map(f => [f.key, f.value]), changes.map(c => [c.key, c.val]));
  assert.deepEqual(frames.flatMap(f => f.changes), changes);
  assert.ok(frames.every(f => f.seq === 7));
  const baseline = baselineFrames({ projections: { remote: { asOfSeq: 7, values: { model: 'new' } } } });
  assert.deepEqual(baseline.flatMap(compatibleProjectionFrames)[0].changes, [changes[0]]);
});

test('remote rc5 batches update every cached projection and survive reconnect', async () => {
  const bridge = fixture();
  bridge.updateCachedProjections = () => {};
  const entry = { abort: new AbortController(), resolvers: { control() {} } };
  const client = { async *stream() {
    yield { type: 'baseline', value: { projections: { remote: { asOfSeq: 1, values: { title: 'old', untouched: 1 } } } } };
    yield { type: 'projection', sessionId: 'remote', seq: 2, changes: [{ key: 'title', val: 'new' }, { key: 'model', val: 'new-model' }] };
    yield { type: 'projection', sessionId: 'bad', seq: 3, changes: [null, {}] };
  } };
  try {
    await assert.rejects(bridge.followControl('Ubuntu', entry, client), /session\/control ended/);
    assert.deepEqual(bridge.projections.get('Ubuntu').get('remote'), {
      asOfSeq: 2, values: { title: 'new', untouched: 1, model: 'new-model' },
    });
    assert.equal(bridge.projections.get('Ubuntu').has('bad'), false);
    async function* windows() { yield { type: 'baseline', value: { projections: {} } }; }
    const reconnect = bridge.mergedControl(windows(), entry.abort.signal);
    const baseline = (await reconnect.next()).value;
    assert.equal(baseline.value.projections.remote.values.model, 'new-model');
    await reconnect.return();
  } finally { await bridge.stop(); }
});
