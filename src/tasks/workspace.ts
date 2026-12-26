import { execFile } from 'node:child_process';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Config } from '../config.js';
import { UserError } from '../errors.js';
import { ensureDir } from '../util/fs.js';
import { slugify } from '../util/text.js';
import type { WorkspaceKind } from './types.js';

const execFileAsync = promisify(execFile);

export interface WorkspaceRequest {
  path?: string;
  repo_url?: string;
  isolation?: 'in_place' | 'worktree';
}

export interface ResolvedWorkspace {
  workspace: WorkspaceKind;
  cwd: string;
  repoUrl?: string;
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function validateRepoUrl(config: Pick<Config, 'repoUrlHosts'>, raw: string): string {
  if (config.repoUrlHosts.length === 0) {
    throw new UserError('repo_url is disabled on this server (operator must set CC_MCP_REPO_URL_HOSTS)');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UserError('repo_url is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new UserError('repo_url must use https');
  if (url.username || url.password) throw new UserError('repo_url must not contain credentials');
  if (url.port || url.search || url.hash) throw new UserError('repo_url must not contain a port, query or fragment');
  if (!config.repoUrlHosts.includes(url.hostname.toLowerCase())) {
    throw new UserError(`repo_url host "${url.hostname}" is not in CC_MCP_REPO_URL_HOSTS`);
  }
  if (!/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(url.pathname)) {
    throw new UserError('repo_url must look like https://host/owner/repo');
  }
  return url.toString();
}

async function resolveAllowedPath(config: Pick<Config, 'allowedRoots'>, requested: string): Promise<string> {
  if (config.allowedRoots.length === 0) {
    throw new UserError('path-based tasks are disabled on this server (operator must set CC_MCP_ALLOWED_ROOTS)');
  }
  if (!isAbsolute(requested)) throw new UserError('path must be absolute');
  let real: string;
  try {
    real = await realpath(resolve(requested));
  } catch {
    throw new UserError('path does not exist or is not accessible');
  }
  const roots = await Promise.all(config.allowedRoots.map((r) => realpath(r).catch(() => r)));
  if (!roots.some((root) => isWithin(root, real))) throw new UserError('path is outside the allowed roots');
  if (!(await stat(real)).isDirectory()) throw new UserError('path is not a directory');
  return real;
}

export async function resolveWorkspace(
  config: Pick<Config, 'allowedRoots' | 'researchDir' | 'dataDir' | 'repoUrlHosts'>,
  taskId: string,
  name: string | undefined,
  req: WorkspaceRequest,
): Promise<ResolvedWorkspace> {
  if (req.path && req.repo_url) throw new UserError('provide either path or repo_url, not both');
  if (req.isolation === 'worktree' && !req.path) throw new UserError('isolation=worktree requires path');

  if (req.repo_url) {
    const url = validateRepoUrl(config, req.repo_url);
    return { workspace: 'repo_url', cwd: join(config.dataDir, 'clones', taskId), repoUrl: url };
  }

  if (req.path) {
    const real = await resolveAllowedPath(config, req.path);
    if (req.isolation !== 'worktree') return { workspace: 'path', cwd: real };
    const dest = join(config.dataDir, 'worktrees', taskId);
    await ensureDir(join(config.dataDir, 'worktrees'));
    const git = (...args: string[]) => execFileAsync('git', ['-C', real, ...args], { timeout: 60_000 });
    let prefix = '';
    try {
      // Skip the extra Git process at the root of a standard checkout.
      const head = await stat(join(real, '.git', 'HEAD')).catch(() => undefined);
      if (!head?.isFile()) {
        prefix = (await git('rev-parse', '--show-prefix')).stdout.replace(/\/?\n$/, '');
      }
      await git('worktree', 'add', '--detach', dest, 'HEAD');
    } catch {
      throw new UserError('could not create a git worktree (is path a git repository with at least one commit?)');
    }
    if (!prefix) return { workspace: 'worktree', cwd: dest };

    // The source directory may be untracked or have a different type in HEAD.
    const cwd = join(dest, prefix);
    const expected = join(await realpath(dest), prefix);
    const actual = await realpath(cwd).catch(() => undefined);
    if (actual !== expected || !(await stat(cwd).catch(() => undefined))?.isDirectory()) {
      await git('worktree', 'remove', dest);
      throw new UserError('path must be a directory in HEAD to use worktree isolation');
    }
    return { workspace: 'worktree', cwd };
  }

  const slug = name ? slugify(name, 30) : '';
  const cwd = join(config.researchDir, slug ? `${taskId}-${slug}` : taskId);
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  return { workspace: 'research', cwd };
}
