import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existingInWorkspace, exportSession, importSession, planSessionFiles } from '../server/session-copy.mjs';

const events = [
  { seq: 0, time: 1, type: 'environment/change', data: { environmentId: 'old' } },
  { seq: 1, time: 2, type: 'workspace-root/change', data: { cwd: '/old', host: { id: 'old', cwd: '/remote' } } },
  { seq: 2, time: 3, type: 'turn/end', data: {} },
  { seq: 3, time: 4, type: 'turn/start', data: {} },
  { seq: 4, time: 5, type: 'turn/end', data: {} },
];

for (const source of ['legacy', 'cold', 'live']) {
  test(`copy reads ${source} sessions and releases the observation`, async () => {
    const reads = [];
    let disposals = 0;
    const legacy = source === 'legacy';
    const services = {
      workspaceRegistry: {
        list: () => [{ sessionIds: ['source'], ...(legacy ? { path: '/old' } : { defaultEnvironmentId: 'old' }) }],
        environments: { mainDirectory: (id) => `/${id}` },
      },
      sessionQuery: { observeSession: async () => ({
        header: { cwd: '/initial' },
        [Symbol.dispose]() { disposals++; },
        ...(legacy ? { events: events.slice(0, 4) } : {
          ...(source === 'cold' ? { persistedEventCount: 4, cursor: 4 } : { cursor: 3 }),
          data: { async readEvents(start, end) { reads.push([start, end]); return events.slice(start, end); } },
        }),
      }) },
    };
    const ctx = { get: (name) => services[name] };
    const copy = await exportSession(ctx, 'source');
    assert.equal(copy.root, '/old');
    assert.deepEqual(copy.events, events.slice(0, 3));
    assert.equal((await planSessionFiles(ctx, 'source')).root, '/old');
    assert.deepEqual(reads, legacy ? [] : [[0, 4], [0, 4]]);
    assert.equal(disposals, 2);
  });
}

for (const current of [true, false]) {
  test(`copy uses ${current ? 'environment and createFromData' : 'legacy workspace and create'} without source bindings`, async () => {
    const steps = [];
    const cwd = process.cwd();
    const workspace = {
      id: 'target', ...(current ? { defaultEnvironmentId: 'new' } : { path: cwd }),
      async attachSession(id) { steps.push(['attach', id]); },
    };
    const agent = { inject(message) { steps.push(['notice', message.source.kind]); } };
    let creation;
    const services = {
      workspaceRegistry: {
        get: (id) => id === workspace.id ? workspace : undefined,
        environments: { mainDirectory(id) { assert.equal(id, 'new'); return cwd; } },
      },
      ...(current ? {
        sessionData: { async create(sessionId, meta, options) { creation = { sessionId, meta, ...options }; return creation; } },
        agents: {
          create: assert.fail,
          async createFromData(data, options) { assert.equal(data, creation); await options.setup({}, agent); },
        },
        sessionController: { agents: { async composeAgent() { return { setup() { steps.push(['setup']); } }; } } },
      } : {
        agents: { async create(options) { creation = options; await options.setup({}, agent); } },
        sessionController: { agents: { installSelection() { steps.push(['setup']); } } },
      }),
    };
    const ctx = { get: (name) => services[name] };
    const copy = { format: 1, cwd: '/old', events: events.slice(0, 3), files: [], images: [] };
    assert.deepEqual(await existingInWorkspace(ctx, workspace.id, []), { root: cwd, existing: [] });
    const result = await importSession(ctx, copy, { workspaceId: workspace.id });
    assert.equal(result.cwd, cwd);
    assert.equal(creation.sessionId, result.sessionId);
    assert.deepEqual(creation.meta, { cwd, isSeeded: true });
    assert.equal(creation.inheritedEventCount, 3);
    const change = current ? 'workspace-root/change' : 'working-directory/change';
    assert.deepEqual(creation.seed.map(event => event.type), [change, change, 'turn/end', 'session/end-seed', change]);
    assert.deepEqual(creation.seed.map(event => event.seq), [0, 1, 2, 3, 4]);
    for (const i of [0, 1, 4]) assert.deepEqual(creation.seed[i].data, { cwd });
    assert.equal(copy.events[0].data.environmentId, 'old');
    assert.equal(copy.events[1].data.host.id, 'old');
    assert.deepEqual(steps, [['setup'], ['notice', 'working-directory'], ['attach', result.sessionId]]);
  });
}
