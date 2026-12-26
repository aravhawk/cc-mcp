import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AuditLog } from '../audit.js';
import { loadConfig, type Config } from '../config.js';
import { UserError } from '../errors.js';
import { systemBackend, systemExec } from '../service/system.js';
import { applyUpdate } from '../update/apply.js';
import { appPaths, detectInstall, packageRoot, readState, updateState, type AppPaths, type InstallSource } from '../update/install.js';
import { gitSource, npmSource, type ReleaseSource } from '../update/sources.js';
import { readJson } from '../util/fs.js';
import { version as cliVersion } from '../version.js';
import { compareVersions, isStable } from '../util/version.js';

function repositoryUrl(): string {
  const pkg = JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as { repository?: { url?: string } };
  return (pkg.repository?.url ?? '').replace(/^git\+/, '').replace(/\.git$/, '');
}

function sourceFor(install: InstallSource): ReleaseSource {
  if (install.kind === 'npm') return npmSource({ exec: systemExec, repository: repositoryUrl() });
  if (install.kind === 'git') return gitSource({ exec: systemExec, origin: install.origin });
  throw new UserError('cannot update this install: it is neither an npm global install nor a git checkout with an origin');
}

/** What the next update would be, and why not when there is none. */
export async function planUpdate(
  config: Pick<Config, 'pinVersion'>,
  paths: AppPaths,
  source: ReleaseSource,
  opts: { to?: string; auto: boolean; running: string },
): Promise<{ target?: string; latest?: string; reason?: string }> {
  const state = await readState(paths);
  const latest = await source.latest();
  await updateState(paths, (s) => void (s.lastCheck = { at: new Date().toISOString(), latest }));

  const wanted = opts.to ?? config.pinVersion ?? latest;
  if (!wanted) return { latest, reason: 'no release has been published yet' };
  const { running } = opts;
  if (wanted === running) return { latest, reason: 'already running it' };
  if (!opts.to && !config.pinVersion && compareVersions(wanted, running) < 0) return { latest, reason: `running ${running}, ahead of the latest release` };
  if (opts.auto && state.failed?.version === wanted) return { latest, reason: `${wanted} failed its health check before (${state.failed.reason}); waiting for a newer release` };
  return { target: wanted, latest };
}

export async function updateCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { check: { type: 'boolean' }, auto: { type: 'boolean' }, to: { type: 'string' } } });
  const to = values.to?.trim().replace(/^v/, '');
  if (to !== undefined && !isStable(to)) throw new UserError(`--to takes a release version such as 1.2.3 (got "${values.to}")`);
  const config = loadConfig();
  const paths = appPaths(config.home);
  const say = (message: string): void => void process.stdout.write(message + '\n');

  if (values.auto && !config.autoUpdate) return say('auto-update is off (CC_MCP_AUTO_UPDATE=false)');
  const state = await readState(paths);
  const install = state.install ?? (await detectInstall(packageRoot(), systemExec));
  const source = sourceFor(install);
  // The CLI on PATH can be several releases behind the service it updates.
  const running = (await readJson<{ version: string }>(join(paths.current, 'package.json')))?.version ?? cliVersion;
  const plan = await planUpdate(config, paths, source, { to, auto: values.auto ?? false, running });

  if (values.check) {
    say(`running  ${running}`);
    say(`latest   ${plan.latest ?? 'none published'}`);
    say(`policy   ${config.pinVersion ? `pinned to ${config.pinVersion}` : config.autoUpdate ? 'auto-update on' : 'auto-update off'}`);
    say(plan.target ? `next     ${plan.target}` : `next     nothing (${plan.reason})`);
    return;
  }
  if (!plan.target) return say(plan.reason!);

  const backend = systemBackend();
  if (!(await backend.status()).installed) throw new UserError('updates swap the code the service runs; install it first: cc-mcp service install');
  const audit = new AuditLog(join(config.dataDir, 'audit.log'));
  const outcome = await applyUpdate(
    { paths, source, backend, config, say, audit: { log: (event, fields = {}) => audit.log(event, { ...fields, via: values.auto ? 'auto-update' : 'cli', os_user: userInfo().username }) } },
    plan.target,
  );
  if (outcome === 'rolled_back') {
    process.exitCode = 1;
    say(`${plan.target} did not start cleanly, so ${running} is running again. Details: cc-mcp service logs`);
  }
}
