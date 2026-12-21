import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { DshUpgrades, installDsh } from '../lib/dsh-upgrade.js';

const target = '0.3.0-rc.4';
const ok = { ok: true, value: { groups: [] } };
const missing = { ok: false, error: { code: 'gateway/internal', message: 'WSL dsh: transport failure for /api/models/catalog: HTTP 404' } };
function fixture() {
  const events = [];
  const c = {
    distro: 'Ubuntu', kind: 'wsl', state: 'connected', session: {},
    facts: { dsh: '0.2.2-rc.1', shell: '/bin/bash' },
    async disconnect() { events.push('disconnect'); this.session = undefined; },
    async connect() { events.push('connect'); this.session = {}; this.facts.dsh = target; this.current = ok; },
    current: missing, legacy: ok,
    async call(path) { events.push(path); return path === 'models/catalog' ? this.current : this.legacy; },
  };
  const upgrades = new DshUpgrades(async () => c, target, async () => { events.push('install'); });
  return { c, upgrades, events };
}

test('only a confirmed legacy catalog prompts, once per WSL session', async () => {
  const { c, upgrades, events } = fixture();
  for (const override of [{ kind: 'ssh' }, { state: 'disconnected' }]) assert.equal(upgrades.status({ ...c, ...override }), undefined);
  assert.equal(upgrades.status(c), undefined);
  assert.equal(upgrades.status(c), undefined);
  await flush();
  assert.deepEqual(upgrades.status(c), { state: 'available', target });
  assert.deepEqual(events, ['models/catalog', 'session/modelCatalog']);
  c.session = {};
  c.current = ok;
  upgrades.status(c);
  await flush();
  assert.equal(upgrades.status(c), undefined);
  await assert.rejects(upgrades.upgrade(c));
});

test('no upgrade for transient errors, missing legacy API, or stale results', async () => {
  for (const current of [ok, { ok: false, error: { code: 'gateway/internal', message: 'HTTP 500' } }, missing]) {
    const { c, upgrades } = fixture();
    c.current = current;
    c.legacy = missing;
    upgrades.status(c);
    await flush();
    assert.equal(upgrades.status(c), undefined);
    await assert.rejects(upgrades.upgrade(c));
  }
  const { c, upgrades } = fixture();
  upgrades.status(c);
  c.session = {};
  await flush();
  assert.equal(upgrades.status(c), undefined);
});

test('upgrade locks the distro, rechecks, reconnects and verifies the new catalog', async () => {
  const { c, upgrades, events } = fixture();
  upgrades.status(c);
  await flush();
  const first = upgrades.upgrade(c);
  assert.equal(upgrades.status(c).state, 'installing');
  await assert.rejects(upgrades.upgrade(c));
  await first;
  assert.deepEqual(events.slice(2), ['models/catalog', 'session/modelCatalog', 'install', 'disconnect', 'connect', 'models/catalog']);
  assert.equal(upgrades.status(c).state, 'done');
  c.session = {};
  assert.equal(upgrades.status(c), undefined);
});

test('never restart a replacement connection or show unverified success', async () => {
  const { c, upgrades, events } = fixture();
  upgrades.status(c);
  await flush();
  upgrades.install = async () => { c.session = {}; };
  await assert.rejects(upgrades.upgrade(c), /Reconnect/);
  assert.ok(!events.includes('disconnect'));
  assert.equal(upgrades.status(c), undefined);
  await flush();
  upgrades.install = async () => {};
  c.connect = async () => { c.session = {}; c.current = { ok: true, value: {} }; };
  await assert.rejects(upgrades.upgrade(c), /could not be verified/);
  assert.equal(upgrades.status(c), undefined);
});

test('a failed install can retry, and an attached dsh is never stopped', async () => {
  const { c, upgrades, events } = fixture();
  c.session.attached = true;
  upgrades.status(c);
  await flush();
  const install = upgrades.install;
  upgrades.install = async () => { throw new Error('npm failed'); };
  await assert.rejects(upgrades.upgrade(c), /npm failed/);
  assert.equal(upgrades.status(c).state, 'available');
  upgrades.install = install;
  await upgrades.upgrade(c);
  assert.equal(upgrades.status(c).state, 'restart');
  assert.ok(!events.includes('disconnect'));
});

test('a changed API or a newer CLI prevents installation', async () => {
  const { c, upgrades, events } = fixture();
  upgrades.status(c);
  await flush();
  c.current = ok;
  await assert.rejects(upgrades.upgrade(c), /changed/);
  c.current = missing;
  c.facts.dsh = '0.4.0';
  upgrades.status(c);
  await flush();
  assert.equal(upgrades.status(c).state, 'manual');
  await assert.rejects(upgrades.upgrade(c));
  assert.ok(!events.includes('install'));
});

test('only a matching npm installation can be upgraded to a pinned version', async () => {
  const { c } = fixture();
  const calls = [];
  const run = async (host, args, { input }) => {
    assert.equal(host, 'Ubuntu');
    assert.equal(args[0], c.facts.shell);
    calls.push(input);
    return { code: 0, stdout: input.includes('npm install') ? `__WSLR__ after=${target}` : `__WSLR__ before=${c.facts.dsh}` };
  };
  await assert.rejects(installDsh(c, target, async () => ({ code: 41 })), /Cannot verify/);
  await assert.rejects(installDsh(c, '0.3.0;echo', run));
  await installDsh(c, target, run);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[0], /npm install/);
  assert.ok(calls[1].includes(`npm install -g @deepseek-ai/dsh@${target}`));
  assert.doesNotMatch(calls[1], /sudo|--force/);
});
