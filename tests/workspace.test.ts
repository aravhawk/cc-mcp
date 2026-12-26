import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { resolveWorkspace } from '../src/tasks/workspace.js';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-worktree-')));
const repo = join(base, 'repo');
const config = { allowedRoots: [repo], dataDir: base, researchDir: base, repoUrlHosts: [] };
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
const pkg = join('packages', 'my app');

beforeAll(() => {
  mkdirSync(join(repo, pkg), { recursive: true });
  writeFileSync(join(repo, pkg, 'index.ts'), 'export {};');
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--no-gpg-sign', '-qm', 'initial');
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

it('keeps the requested package as the working directory in an isolated checkout', async () => {
  const ws = await resolveWorkspace(config, 't_pkg', undefined, { path: join(repo, pkg), isolation: 'worktree' });
  expect(ws.cwd).toBe(join(base, 'worktrees', 't_pkg', pkg));
});

it('rejects a directory missing from HEAD without leaving a worktree behind', async () => {
  const path = join(repo, 'untracked');
  mkdirSync(path);
  const before = git('worktree', 'list', '--porcelain');
  await expect(resolveWorkspace(config, 't_missing', undefined, { path, isolation: 'worktree' })).rejects.toThrow(/directory.*HEAD/);
  expect(git('worktree', 'list', '--porcelain')).toBe(before);
});
