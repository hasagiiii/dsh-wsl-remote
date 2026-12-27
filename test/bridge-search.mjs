import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { mergedSearchStream } from '../lib/bridge/search.js';

const matches = (...ids) => ({ type: 'matches', items: ids.map(sessionId => ({ sessionId })) });
const done = { type: 'done', hasMore: false, available: true, complete: true };
const args = { request: { query: 'hello', seen: ['seen'], continuation: true } };
async function* frames(...values) { yield* values; }
function fixture(client) {
  return {
    lifetime: new AbortController(), live: new Map([['Ubuntu', {}]]), client: async () => client,
    workspaceStates: new Map([['Ubuntu', { archivedSessionIds: ['archive'] }]]),
  };
}

test('search streams local matches before a slow remote and combines coverage just once', async () => {
  const ready = Promise.withResolvers();
  const bridge = fixture({ async *stream(endpoint, payload) {
    assert.equal(endpoint, 'session/searchStream');
    assert.deepEqual(payload, { args });
    await ready.promise;
    yield matches('seen', 'local', 'remote');
    yield { ...done, hasMore: true, complete: false, progress: { state: 'indexing' } };
  } });
  const stream = mergedSearchStream(bridge, frames(matches('local'), done), args);
  assert.deepEqual((await stream.next()).value, matches('local'));
  ready.resolve();
  assert.deepEqual(await Array.fromAsync(stream), [matches('remote'),
    { ...done, hasMore: true, complete: false, progress: { state: 'indexing' } }]);
});

test('legacy search strips new options, honors seen and archived, and terminates pagination', async () => {
  const bridge = fixture({
    async *stream() { throw Object.assign(new Error(), { code: 'gateway/invocation-unavailable' }); },
    async call(endpoint, payload) {
      assert.equal(endpoint, 'session/search');
      assert.deepEqual(payload, { args: { request: { query: 'hello' } } });
      return { ok: true, value: { items: matches('seen', 'archive', 'ordinary').items, hasMore: true } };
    },
  });
  for (const [archived, ids] of [[undefined, ['ordinary']], ['only', ['archive']], ['include', ['archive', 'ordinary']]]) {
    const local = frames({ ...done, available: false });
    const stream = mergedSearchStream(bridge, local, { request: { ...args.request, archived, expanded: true } });
    assert.deepEqual(await Array.fromAsync(stream), [matches(...ids), done]);
  }
});

test('a remote failure keeps local results and never retries a denied or partially read search', async () => {
  for (const started of [true, false]) {
    let called = false;
    const bridge = fixture({ async *stream() {
      if (started) yield matches('seen');
      throw Object.assign(new Error(), { code: started ? 'gateway/invocation-unavailable' : 'gateway/forbidden' });
    }, call() { called = true; } });
    const stream = mergedSearchStream(bridge, frames(matches('local'), done), args);
    assert.deepEqual(await Array.fromAsync(stream), [matches('local'), { ...done, complete: false, progress: { state: 'failed' } }]);
    assert.equal(called, false);
  }
});

test('malformed batches and incomplete remote streams cannot interrupt the local search', async () => {
  for (const remote of [frames({ type: 'matches', items: [null] }), frames({ type: 'done' }), frames()]) {
    const bridge = fixture({ stream: () => remote });
    const stream = mergedSearchStream(bridge, frames(matches('local'), done), args);
    assert.deepEqual(await Array.fromAsync(stream), [matches('local'), { ...done, complete: false, progress: { state: 'failed' } }]);
  }
});

test('cancelling a search or stopping the bridge closes a pending read on both hosts', async () => {
  for (const stopBridge of [true, false]) {
    const stop = new AbortController();
    let closed = false, remoteSignal;
    const local = { [Symbol.asyncIterator]() { return this; }, next() { return new Promise(() => {}); }, return() { closed = true; } };
    const bridge = fixture({ async *stream(endpoint, payload, signal) {
      remoteSignal = signal;
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    } });
    const pending = mergedSearchStream(bridge, local, args, stop.signal).next();
    await tick();
    (stopBridge ? bridge.lifetime : stop).abort();
    assert.equal((await pending).done, true);
    assert.equal(remoteSignal.aborted, true);
    assert.equal(closed, true);
  }
});
