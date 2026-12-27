// Evaluate this plugin's manifest with DSH's own compatibility check against the installed runtime.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluatePluginCompatibility, getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot';
import { desktopVersion } from '../lib/dsh-upgrade.js';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const runtime = getDshRuntimeVersion();
delete process.env.DSH_INSTALL_DIR;
assert.equal(await desktopVersion(), runtime, 'the desktop Host needs no CLI environment override');
const issue = evaluatePluginCompatibility(manifest, {}, runtime);
console.log(`runtime ${runtime}; ${manifest.name}@${manifest.version}: ${issue === undefined ? 'compatible' : `INCOMPATIBLE ${JSON.stringify(issue.requirements)}`}`);
assert.equal(issue, undefined, `unsupported installed runtime ${runtime}`);
for (const [version, supported] of [
  ['0.2.1-rc.4', false], ['0.2.1-rc.5', true], ['0.2.2-rc.1', true], ['0.2.2', true],
  ['0.2.3-rc.1', false], ['0.3.0-rc.1', false], ['0.3.0-rc.2', true], ['0.3.0-rc.5', true],
  ['0.3.0', true], ['0.3.1-rc.1', false],
  ['0.4.0-alpha.3', false], ['0.4.0-rc.1', true], ['0.4.0', true], ['0.4.1-rc.1', false],
]) {
  const result = evaluatePluginCompatibility(manifest, {}, version);
  assert.equal(result === undefined, supported, version);
  console.log(`  on ${version}: ${result === undefined ? 'compatible' : 'incompatible'}`);
}
