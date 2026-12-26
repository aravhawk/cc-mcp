import { readdir, rename, rm } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { Config } from '../config.js';
import type { ServiceBackend } from '../service/backend.js';
import { waitHealthy } from '../service/health.js';
import { UserError } from '../errors.js';
import { withLock } from '../util/fs.js';
import { isStable } from '../util/version.js';
import { currentTarget, pointCurrent, updateState, type AppPaths } from './install.js';
import type { ReleaseSource } from './sources.js';

export interface ApplyDeps {
  paths: AppPaths;
  source: ReleaseSource;
  backend: ServiceBackend;
  config: Pick<Config, 'host' | 'port' | 'dataDir'>;
  audit: { log(event: string, fields?: Record<string, unknown>): void };
  say: (message: string) => void;
  healthTimeoutMs?: number;
  healthy?: typeof waitHealthy;
}

const releaseDirOf = (paths: AppPaths, target: string | undefined): string | undefined => {
  if (!target?.startsWith(paths.releases + sep)) return undefined;
  return relative(paths.releases, target).split(sep)[0];
};

/** Keeps the running release and the rollback target; everything else (old releases, abandoned stages) goes. */
async function prune(paths: AppPaths, keep: Array<string | undefined>): Promise<void> {
  const keepDirs = new Set(keep.map((target) => releaseDirOf(paths, target)));
  for (const name of await readdir(paths.releases).catch(() => [] as string[])) {
    if (!keepDirs.has(name)) await rm(join(paths.releases, name), { recursive: true, force: true });
  }
}

/**
 * Stage and verify first (nothing running is touched), then swap app/current and restart. If the new version does not
 * come up healthy, swap back. Task runners are detached from the service, so none of this interrupts a running task.
 */
export async function applyUpdate(deps: ApplyDeps, version: string): Promise<'updated' | 'rolled_back'> {
  const { paths, source, backend, config, audit, say } = deps;
  const timeoutMs = deps.healthTimeoutMs ?? 60_000;
  const healthy = deps.healthy ?? waitHealthy;
  if (!isStable(version)) throw new UserError(`not a release version: "${version}"`);

  const locked = (err: unknown) => {
    if ((err as Error).message.startsWith('timed out waiting for lock')) throw new UserError('another update is already running; see app/update.log');
    throw err;
  };
  return withLock(join(paths.dir, 'update'), async () => {
    // A second updater can finish between planning and acquiring this lock.
    const previous = await currentTarget(paths);
    if (releaseDirOf(paths, previous) === version) throw new UserError(`${version} is already current`);
    const stageDir = join(paths.releases, `.stage-${process.pid}`);
    const releaseDir = join(paths.releases, version);
    await rm(stageDir, { recursive: true, force: true });

    say(`Fetching and verifying cc-mcp ${version}`);
    let target: string;
    try {
      const root = await source.stage(version, stageDir);
      await rm(releaseDir, { recursive: true, force: true });
      await rename(stageDir, releaseDir);
      target = join(releaseDir, relative(stageDir, root));
    } catch (err) {
      await rm(stageDir, { recursive: true, force: true });
      audit.log('update_rejected', { version, reason: (err as Error).message });
      throw err;
    }

    const since = Date.now();
    say(`Switching to ${version} and restarting (running tasks keep going)`);
    await pointCurrent(paths, target);
    await updateState(paths, (state) => {
      state.previous = previous;
      delete state.failed;
    });

    let reason: string | undefined;
    try {
      await backend.restart();
      if (!(await healthy(config, { timeoutMs, version, since }))) reason = 'the new version did not become healthy in time';
    } catch (err) {
      reason = (err as Error).message;
    }

    if (!reason) {
      await prune(paths, [target, previous]);
      audit.log('update_applied', { version });
      say(`Now running ${version}`);
      return 'updated';
    }

    say(`Rolling back: ${reason}`);
    if (!previous) throw new Error(`${reason}, and there is no previous release to roll back to`);
    await pointCurrent(paths, previous);
    await backend.restart().catch(() => undefined);
    const recovered = await healthy(config, { timeoutMs });
    await updateState(paths, (state) => void (state.failed = { version, at: new Date().toISOString(), reason: reason! }));
    audit.log('update_rolled_back', { version, reason, recovered });
    if (!recovered) say('The previous version is not answering either: check "cc-mcp service logs"');
    return 'rolled_back';
  }, { timeoutMs: 1000, staleMs: 3_600_000 }).catch(locked);
}
