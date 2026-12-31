import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { missingModelCatalog } from './models.js';
import { runOn } from './transport.js';
import { compareVersions } from './version.js';

const VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;

// Use the same runtime version as Plugin Manager. Desktop may only expose
// DSH_INSTALL_DIR to child tools, not to the Host process itself.
export async function desktopVersion() {
  try {
    const { getDshRuntimeVersion } = await import('@deepseek-ai/dsh-app-boot');
    const version = getDshRuntimeVersion();
    if (VERSION.test(version)) return version;
  } catch { /* Older hosts may not export the runtime helper. */ }
  try {
    const { name, version } = JSON.parse(readFileSync(join(process.env.DSH_INSTALL_DIR, 'package.json'), 'utf8'));
    if (name === '@deepseek-ai/dsh' && VERSION.test(version)) return version;
  } catch {}
}

async function catalogMode(client) {
  const signal = AbortSignal.timeout(12000);
  const current = await client.call('models/catalog', { args: {} }, signal);
  if (signal.aborted) return;
  if (current.ok) return Array.isArray(current.value?.groups) ? 'current' : undefined;
  if (!missingModelCatalog(current)) return;
  const legacy = await client.call('session/modelCatalog', { args: {} }, signal);
  if (!signal.aborted && legacy.ok && Array.isArray(legacy.value?.groups)) return 'legacy';
}

// The same interactive login PATH as launch.sh, including nvm. Only update
// the npm installation which owns the active executable. No sudo or --force.
export async function installDsh(connection, target, run = runOn) {
  const { shell, dsh } = connection.facts;
  if (!shell?.startsWith('/') || !VERSION.test(target) || !VERSION.test(dsh) ||
      compareVersions(dsh, target) >= 0) throw new Error('Cannot verify dsh upgrade versions');
  const session = connection.session;
  const script = [
    'set -e',
    'cd "$HOME"',
    'case "$(command -v npm)" in /mnt/*|"") exit 41 ;; esac',
    'root=$(npm root -g)',
    'exe=$(readlink -f "$(command -v dsh)")',
    'pkg=$(readlink -f "$root/@deepseek-ai/dsh")',
    'case "$exe" in "$pkg"/*) ;; *) exit 41 ;; esac',
    'before=$(dsh --version </dev/null)',
    `test "$before" = '${dsh}' || exit 42`,
    'printf "\\n__WSLR__ before=%s\\n" "$before"',
  ].join('\n');
  const execute = (input, timeoutMs) => run(connection.distro, [shell, '-ilc', 'exec /bin/sh -s'], { input, timeoutMs });
  const check = await execute(script, 30000);
  if (check.code !== 0 || !check.stdout.split(/\r?\n/).includes(`__WSLR__ before=${dsh}`)) {
    throw new Error('Cannot verify the active npm installation of dsh. Update it in WSL and reconnect.');
  }
  if (connection.session !== session || connection.state !== 'connected') throw new Error('WSL connection changed before installation');
  const install = await execute(`${script}\n` +
    `npm install -g @deepseek-ai/dsh@${target} --no-fund --no-audit </dev/null\n` +
    'printf "\\n__WSLR__ after=%s\\n" "$(dsh --version)"', 300000);
  if (install.code !== 0) throw new Error(`npm install failed in WSL (${install.stderr.match(/npm (?:error|ERR!) code (\w+)/i)?.[1] ?? install.code}). Check npm permissions and network access.`);
  const after = /^__WSLR__ after=(.+)$/m.exec(install.stdout)?.[1];
  if (compareVersions(after, target) !== 0) throw new Error(`Could not verify dsh ${target} on the WSL login PATH`);
}

export class DshUpgrades {
  constructor(client, target, install = installDsh) {
    this.client = client;
    this.target = target;
    if (!target) desktopVersion().then(version => { this.target = version; });
    this.install = install;
    this.checks = new WeakMap();
    this.busy = new Set();
  }

  // Never block the connections poll. A late result only belongs to the
  // original session. Retry inconclusive probes after a cooldown.
  status(connection) {
    if (connection?.kind !== 'wsl') return;
    if (this.busy.has(connection.distro)) return { state: 'installing', target: this.target };
    const { session, state, facts } = connection;
    if (state !== 'connected' || !session) return;
    let check = this.checks.get(session);
    if (check?.installed) return { state: 'restart', target: this.target };
    if (!check || check.retryAt <= Date.now()) {
      check = {};
      this.checks.set(session, check);
      this.probe(connection).then((mode) => {
        if (!mode) check.retryAt = Date.now() + 30000;
        else check.mode = mode;
      });
    }
    // The catalog determines urgency. Version alignment is useful even when
    // the current API works or the catalog probe is temporarily unavailable.
    const target = this.target;
    const required = check.mode === 'legacy';
    if (!VERSION.test(target) || !VERSION.test(facts?.dsh)) {
      return { state: required ? 'manual' : 'unknown', target };
    }
    const difference = compareVersions(facts.dsh, target);
    if (difference < 0) return { state: 'available', target, required };
    if (required) return { state: session.attached ? 'restart' : 'manual', target };
    return { state: difference > 0 ? 'ahead' : check.verified ? 'done' : 'aligned', target };
  }

  async probe(connection) {
    try {
      return await catalogMode(await this.client(connection.distro));
    } catch { /* A transient transport failure is not evidence of an old API. */ }
  }

  async upgrade(connection) {
    const offer = this.status(connection);
    if (offer?.state !== 'available') throw new Error('No pending WSL dsh upgrade');
    const { distro, session } = connection;
    this.busy.add(distro);
    try {
      await this.install(connection, offer.target);
      if (connection.session !== session || connection.state !== 'connected') throw new Error('dsh installed. Reconnect to verify the new WSL session.');
      if (session.attached) {
        this.checks.set(session, { installed: true });
        return;
      }
      await connection.disconnect();
      await connection.connect();
      const next = connection.session;
      if (!next || connection.state !== 'connected') throw new Error('Reconnect WSL to verify the dsh upgrade');
      const verified = await this.probe(connection);
      if (connection.session !== next || connection.state !== 'connected') throw new Error('Connection changed during verification. Reconnect to verify dsh.');
      if (connection.facts?.dsh !== offer.target) throw new Error(`Expected dsh ${offer.target} after reconnect. Check the WSL login PATH.`);
      if (verified) this.checks.set(next, { mode: verified, verified: verified === 'current' });
      if (verified !== 'current') throw new Error('dsh installed, but the new model catalog could not be verified. Reconnect and retry.');
    } finally {
      this.busy.delete(distro);
    }
  }
}
