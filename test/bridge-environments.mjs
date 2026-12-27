import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WslBridge } from '../lib/bridge/bridge.js';
import { applyWorkspaceFrame, emptyWorkspaceState, mergeWorkspaces } from '../lib/bridge/merge.js';
import { writeBridgeCache, loadBridgeCache } from '../lib/bridge/cache.js';
import { mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = path => ({ kind: 'dir', path });
const item = (workspaceId, path, defaultEnvironmentId) => ({ workspaceId, path, title: 'project', sessionIds: [], defaultEnvironmentId, createdAt: '1', updatedAt: '2' });
const env = { environmentId: 'e', resources: [dir('/work'), dir('/extra')], createdAt: '1', updatedAt: '2' };
const windows = { ...emptyWorkspaceState(), items: [item('local', 'C:\\repo', 'windows-env')], environments: [] };
const remote = { ...emptyWorkspaceState(), items: [item('w', '/work', 'e')], environments: [env] };

test('workspace/follow preserves ordered environments across replacement, edits, removal and old hosts', () => {
  let state = applyWorkspaceFrame(emptyWorkspaceState(), { type: 'baseline', value: remote });
  assert.deepEqual(state, remote);
  const update = { ...env, resources: [dir('/work'), dir('/other')] };
  state = applyWorkspaceFrame(state, { type: 'environment', environment: update });
  const legacy = { ...emptyWorkspaceState(), items: [item('old', '/work')] };
  const { baseline } = mergeWorkspaces({ windows, hosts: [{ distro: 'Ubuntu', state }, { distro: 'Debian', state: legacy }], order: ['old', 'w'] });
  assert.deepEqual(baseline.environments.map(e => e.environmentId), baseline.items.map(i => i.defaultEnvironmentId));
  assert.deepEqual(baseline.environments[0].resources, [dir('/work')]);
  assert.deepEqual(baseline.environments[1], update);
  assert.deepEqual(applyWorkspaceFrame(state, { type: 'environmentRemoved', environmentId: 'e' }).environments, []);
  assert.deepEqual(applyWorkspaceFrame(state, { type: 'replace', value: legacy }), legacy);
  assert.equal(legacy.items[0].defaultEnvironmentId, undefined);
});

test('sidebar cache round trips only owned environments and directory fields', () => {
  const folder = mkdtempSync(join(tmpdir(), 'wsl-env-'));
  const file = join(folder, 'cache.json');
  try {
    const workspace = { ...remote, environments: [{ ...env, extra: 'ignored' }, { ...env, environmentId: 'other' }] };
    writeBridgeCache('web', { Ubuntu: { workspace } }, file);
    assert.deepEqual(loadBridgeCache('web', file).Ubuntu.workspace, remote);
  } finally { unlinkSync(file); rmdirSync(folder); }
});

function fixture() {
  const bridge = new WslBridge({ platform: 'win32', logger: {}, windows: { workspaces: () => windows },
    hosts: { distros: () => ['Ubuntu', 'ssh:dev'], connected: () => true, loadOrder: () => [] } });
  bridge.workspaceStates.set('Ubuntu', remote);
  bridge.workspaceStates.set('ssh:dev', { ...emptyWorkspaceState(), items: [item('old', '/legacy')] });
  const calls = [];
  bridge.client = async host => ({ async call(endpoint, { args }) {
    calls.push([host, endpoint, args]);
    return { ok: true, value: { unavailable: args.request?.resources ?? [] } };
  } });
  const rpc = (name, request) => bridge.dispatchRpc(`workspace/${name}`, { args: { request } }, undefined, undefined,
    () => ({ ok: true, value: { unavailable: [] } }));
  return { bridge, calls, rpc };
}

test('environment updates use the owning host and reject cross-host changes', async () => {
  const { rpc, calls } = fixture();
  const update = (environmentId, path) => rpc('updateEnvironment', { environmentId, resources: [dir(path)] });
  assert.ok((await update('e', '\\\\wsl.localhost\\Ubuntu\\repo')).ok);
  assert.deepEqual(calls[0], ['Ubuntu', 'workspace/updateEnvironment', { request: { environmentId: 'e', resources: [dir('/repo')] } }]);
  for (const [id, path] of [['e', 'C:\\repo'], ['e', 'ssh://dev/tmp'], ['windows-env', 'ssh://dev/tmp'], ['legacy:old', '/legacy']]) {
    assert.equal((await update(id, path)).ok, false);
  }
  assert.equal(calls.length, 1);
});

test('resource checks keep the original paths and order across hosts', async () => {
  const { rpc, calls } = fixture();
  const resources = [dir('ssh://dev/tmp'), dir('C:\\repo'), dir('/extra'), dir('\\\\wsl.localhost\\Ubuntu\\x')];
  const result = await rpc('checkResources', { resources });
  assert.deepEqual(result.value.unavailable, [resources[0], resources[2], resources[3]]);
  assert.deepEqual(calls.map(([host,, args]) => [host, args.request.resources]), [['ssh:dev', [dir('/tmp')]], ['Ubuntu', [dir('/extra'), dir('/x')]]]);
});

test('file coordinates follow the remote protocol and explicit host ids are never discarded', () => {
  const { bridge } = fixture();
  const old = { workspaceFileScopeId: 's', path: '/a' };
  const current = { workspaceFileScopeId: 's', location: { path: '/a' } };
  const targeted = { ...current, location: { path: '/a', hostId: 'other' } };
  for (const method of ['read', 'readBytes', 'stat', 'changes', 'list', 'search']) {
    const convert = (host, args) => bridge.remoteArgs(host, `workspaceFiles/${method}`, args, new Map());
    assert.deepEqual(convert('Ubuntu', old), current);
    assert.deepEqual(convert('Ubuntu', targeted), targeted);
    assert.deepEqual(convert('ssh:dev', current), old);
    assert.throws(() => convert('ssh:dev', targeted), { code: 'workspace-file/host-not-authorized' });
  }
});
