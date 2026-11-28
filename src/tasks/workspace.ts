import { execFile } from 'node:child_process';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Config } from '../config.js';
import { UserError } from '../errors.js';
import { ensureDir } from '../util/fs.js';
import { slugify } from '../util/misc.js';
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
  source?: { path?: string; repo_url?: string };
}

export function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function validateRepoUrl(config: Pick<Config, 'allowRepoUrl' | 'repoUrlHosts'>, raw: string): string {
  if (!config.allowRepoUrl) {
    throw new UserError('repo_url is disabled on this server (operator must set CC_MCP_ALLOW_REPO_URL=true)');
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
  config: Pick<Config, 'allowedRoots' | 'researchDir' | 'dataDir' | 'allowRepoUrl' | 'repoUrlHosts'>,
  taskId: string,
  name: string | undefined,
  req: WorkspaceRequest,
): Promise<ResolvedWorkspace> {
  if (req.path && req.repo_url) throw new UserError('provide either path or repo_url, not both');
  if (req.isolation === 'worktree' && !req.path) throw new UserError('isolation=worktree requires path');

  if (req.repo_url) {
    const url = validateRepoUrl(config, req.repo_url);
    return { workspace: 'repo_url', cwd: join(config.dataDir, 'clones', taskId), source: { repo_url: url } };
  }

  if (req.path) {
    const real = await resolveAllowedPath(config, req.path);
    if (req.isolation !== 'worktree') return { workspace: 'path', cwd: real, source: { path: real } };
    const dest = join(config.dataDir, 'worktrees', taskId);
    await ensureDir(join(config.dataDir, 'worktrees'));
    try {
      await execFileAsync('git', ['-C', real, 'worktree', 'add', '--detach', dest, 'HEAD'], { timeout: 60_000 });
    } catch {
      throw new UserError('could not create a git worktree (is path a git repository with at least one commit?)');
    }
    return { workspace: 'worktree', cwd: dest, source: { path: real } };
  }

  const slug = name ? slugify(name, 30) : '';
  const cwd = join(config.researchDir, slug ? `${taskId}-${slug}` : taskId);
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  return { workspace: 'research', cwd };
}
