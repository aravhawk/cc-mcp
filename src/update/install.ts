import { readlink, realpath, rename, rm, symlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Exec } from '../service/backend.js';
import { readJson, updateJson, ensureDir } from '../util/fs.js';

export interface AppPaths {
  dir: string;
  /** Symlink to the package root the service runs. Swapping it is the whole update. */
  current: string;
  releases: string;
  state: string;
  log: string;
}

export const appPaths = (home: string): AppPaths => {
  const dir = join(home, 'app');
  return { dir, current: join(dir, 'current'), releases: join(dir, 'releases'), state: join(dir, 'state.json'), log: join(dir, 'update.log') };
};

/** Root of the package this code runs from (a checkout, a global npm install or a staged release). */
export const packageRoot = (): string => fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');

export type InstallSource = { kind: 'git'; origin: string } | { kind: 'npm' } | { kind: 'unknown' };

/**
 * A package under node_modules (directly or in an @scope folder) is an npm install even when some parent directory (a dotfiles repo in ~, say) is a git
 * checkout; and a git install has to be a checkout whose top level is the package itself.
 */
export async function detectInstall(root: string, exec: Exec): Promise<InstallSource> {
  const parent = dirname(root);
  if (basename(basename(parent).startsWith('@') ? dirname(parent) : parent) === 'node_modules') return { kind: 'npm' };
  const top = await exec('git', ['-C', root, 'rev-parse', '--show-toplevel']);
  if (top.code !== 0 || (await realpath(top.stdout.trim()).catch(() => '')) !== (await realpath(root).catch(() => root))) return { kind: 'unknown' };
  const origin = await exec('git', ['-C', root, 'remote', 'get-url', 'origin']);
  if (origin.code === 0 && origin.stdout.trim()) return { kind: 'git', origin: origin.stdout.trim() };
  return { kind: 'unknown' };
}

export interface UpdateState {
  install?: InstallSource;
  /** Package root the service ran before the last swap; the rollback target. */
  previous?: string;
  failed?: { version: string; at: string; reason: string };
  lastCheck?: { at: string; latest?: string };
}

export const readState = async (paths: AppPaths): Promise<UpdateState> => (await readJson<UpdateState>(paths.state)) ?? {};

export const updateState = (paths: AppPaths, fn: (state: UpdateState) => void): Promise<void> =>
  updateJson<UpdateState, void>(paths.state, () => ({}), fn);

export async function currentTarget(paths: AppPaths): Promise<string | undefined> {
  try {
    return await readlink(paths.current);
  } catch {
    return undefined;
  }
}

/** Atomic: the new link is created beside the old one and renamed over it, so there is never a moment without a target. */
export async function pointCurrent(paths: AppPaths, target: string): Promise<void> {
  await ensureDir(paths.dir);
  const tmp = `${paths.current}.${process.pid}.new`;
  await rm(tmp, { force: true });
  await symlink(target, tmp);
  await rename(tmp, paths.current);
}
