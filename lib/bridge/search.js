// DSH 0.4 streams search results. An older remote has only session/search,
// which accepts { query } and includes archived sessions in its one page.
async function* remoteSearch(bridge, host, args, signal) {
  const client = await bridge.client(host);
  signal.throwIfAborted();
  let started = false;
  try {
    for await (const frame of client.stream('session/searchStream', { args }, signal)) {
      started = true;
      if (frame?.type === 'matches') {
        if (!Array.isArray(frame.items) || frame.items.some(item => typeof item?.sessionId !== 'string')) {
          throw new Error('Invalid remote session search results');
        }
      } else if (frame?.type !== 'done' || typeof frame.available !== 'boolean' ||
          typeof frame.complete !== 'boolean' || typeof frame.hasMore !== 'boolean') {
        throw new Error('Invalid remote session search status');
      }
      yield frame;
    }
    return;
  } catch (error) {
    if (signal.aborted || started || error?.code !== 'gateway/invocation-unavailable') throw error;
  }

  const { query, archived = 'exclude' } = args.request;
  const result = await client.call('session/search', { args: { request: { query } } }, signal);
  if (!result.ok) throw result.error;
  const archivedIds = new Set(bridge.workspaceStates.get(host)?.archivedSessionIds);
  const seen = new Set(args.request.seen);
  const items = result.value.items.filter(({ sessionId }) => typeof sessionId === 'string' && !seen.has(sessionId) &&
    (archived === 'include' || archivedIds.has(sessionId) === (archived === 'only')));
  if (items.length) yield { type: 'matches', items };
  // A legacy index cannot advance a cursor. Don't offer the same page forever.
  yield {
    type: 'done', available: result.value.available ?? true, complete: result.value.complete ?? true,
    hasMore: Boolean(result.value.hasMore && !args.request.expanded && items.length),
  };
}

// Merge in arrival order while preserving each host's rank. Keep just one read
// outstanding per host, and emit one coverage report for the whole window.
export async function* mergedSearchStream(bridge, windows, args, signal) {
  const stop = new AbortController();
  const active = AbortSignal.any([stop.signal, bridge.lifetime.signal, ...(signal ? [signal] : [])]);
  const local = windows[Symbol.asyncIterator]();
  const pending = new Map();
  const read = (iterator) => pending.set(iterator, Promise.resolve().then(() => iterator.next()).then(
    (result) => ({ iterator, result }), (error) => ({ iterator, error }),
  ));
  const seen = new Set(args.request?.seen);
  const done = { type: 'done', hasMore: false, available: false, complete: true };
  const cancelled = new Promise((resolve) => active.addEventListener('abort', () => resolve(null), { once: true }));
  try {
    if (active.aborted) {
      close(local);
      return;
    }
    read(local);
    for (const host of bridge.live.keys()) read(remoteSearch(bridge, host, args, active));
    while (pending.size) {
      const next = await Promise.race([cancelled, ...pending.values()]);
      if (!next || active.aborted) return;
      const { iterator, result, error } = next;
      const frame = result?.value;
      if (!result || result.done || !['matches', 'done'].includes(frame?.type)) {
        if (iterator === local) throw error ?? new Error('Windows session search ended without a result');
        done.complete = false;
        if (done.progress?.state !== 'indexing') done.progress = { state: 'failed' };
      } else if (frame.type === 'matches') {
        const items = frame.items.filter(({ sessionId }) => {
          if (seen.has(sessionId)) return false;
          seen.add(sessionId);
          return true;
        });
        if (items.length) yield { type: 'matches', items };
        if (active.aborted) return;
        read(iterator);
        continue;
      } else {
        done.available ||= frame.available;
        done.hasMore ||= frame.hasMore;
        done.complete &&= frame.complete;
        // Only active indexing warrants an automatic retry in the sidebar.
        const state = frame.progress?.state;
        if (state && (state === 'indexing' || !done.progress || done.progress.state === 'settled')) done.progress = { state };
      }
      pending.delete(iterator);
      close(iterator);
    }
    yield done;
  } finally {
    stop.abort();
    for (const iterator of pending.keys()) close(iterator);
  }
}

// An interrupted generator may still have an unresolved next().
function close(iterator) {
  Promise.resolve().then(() => iterator.return?.()).catch(() => {});
}
