import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runTask } from '../src/tasks/runner.js';
import { TaskStore } from '../src/tasks/store.js';
import type { TaskMeta, TaskStatus } from '../src/tasks/types.js';
import { fakeClaude, startTestServer, waitFor, type TestServer } from './helpers.js';

let srv: TestServer | undefined;
afterEach(async () => {
  await srv?.cleanup();
  srv = undefined;
});

describe('detached runner', () => {
  it('survives a server restart and keeps its task state', async () => {
    srv = await startTestServer();
    const c = await srv.client(await srv.token('t'));
    const { data: started } = await c.call('start_task', { prompt: 'SLEEP:1500 survive' });
    await waitFor(() => srv!.claudeCalls().some((x) => x.prompt.includes('survive')));
    const before = await c.call('get_task', { task_id: started.id });
    expect(before.data.state).toBe('running');

    await srv.restart();
    const c2 = await srv.client(await srv.token('t'));
    const finished = await waitFor(async () => {
      const r = await c2.call('wait_task', { task_id: started.id, timeout_seconds: 5 });
      return r.data.state === 'completed' ? r.data : false;
    });
    expect(finished.result).toContain('Answer: SLEEP:1500 survive');
    expect(srv.claudeCalls().filter((x) => x.prompt.includes('survive'))).toHaveLength(1);
  });

  it('marks a task failed when its runner disappears, and allows resuming it', async () => {
    srv = await startTestServer({}, { staleHeartbeatMs: 1500 });
    const c = await srv.client(await srv.token('t'));
    const { data: started } = await c.call('start_task', { prompt: 'SLEEP:60000 lost' });
    await waitFor(() => srv!.claudeCalls().some((x) => x.prompt.includes('lost')));
    const store = new TaskStore(srv.config.dataDir);
    const status = (await store.getStatus(started.id))!;
    for (const pid of [status.runnerPid!, status.claudePid ?? 0]) {
      if (pid) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
    const lost = await waitFor(async () => {
      const r = await c.call('get_task', { task_id: started.id });
      return r.data.state === 'failed' ? r.data : false;
    }, 30_000);
    expect(lost.stop_reason).toBe('runner_lost');
    expect(lost.error).toContain('runner process disappeared');
    await c.call('send_message', { task_id: started.id, message: 'recover please' });
    const recovered = await waitFor(async () => {
      const r = await c.call('wait_task', { task_id: started.id, timeout_seconds: 5 });
      return r.data.state === 'completed' ? r.data : false;
    }, 20_000);
    expect(recovered.result).toContain('recover please');
  });

  it('enforces the concurrency cap with a FIFO queue and cancelling queued tasks', async () => {
    srv = await startTestServer({ CC_MCP_MAX_CONCURRENT: '1', CC_MCP_MAX_QUEUE: '2' });
    const c = await srv.client(await srv.token('t'));
    const a = (await c.call('start_task', { prompt: 'SLEEP:1200 first' })).data;
    const b = (await c.call('start_task', { prompt: 'second' })).data;
    const d = (await c.call('start_task', { prompt: 'third' })).data;
    const overflow = await c.call('start_task', { prompt: 'fourth' });
    expect(overflow.isError).toBe(true);
    expect(overflow.text).toContain('queue is full');

    expect((await c.call('get_task', { task_id: b.id })).data).toMatchObject({ state: 'queued', queue_position: 1 });
    expect((await c.call('get_task', { task_id: d.id })).data).toMatchObject({ state: 'queued', queue_position: 2 });
    const cancelled = await c.call('cancel_task', { task_id: d.id });
    expect(cancelled.data.state).toBe('cancelled');

    for (const id of [a.id, b.id]) {
      const done = await c.call('wait_task', { task_id: id, timeout_seconds: 30 });
      expect(done.data.state).toBe('completed');
    }
    const aDone = (await c.call('get_task', { task_id: a.id })).data;
    const bDone = (await c.call('get_task', { task_id: b.id })).data;
    expect(Date.parse(bDone.started_at)).toBeGreaterThanOrEqual(Date.parse(aDone.finished_at) - 50);
    expect(srv.claudeCalls().some((x) => x.prompt.includes('third'))).toBe(false);
  });

  it('stops a run that exceeds its time limit', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cc-mcp-runner-'));
    const store = new TaskStore(dataDir);
    const cwd = join(dataDir, 'work');
    mkdirSync(cwd);
    const id = 't_0000000001abc';
    const now = new Date().toISOString();
    const meta: TaskMeta = {
      id, owner: 'x', tags: [], prompt: 'SLEEP:60000', workspace: 'research', cwd, model: 'opus', effort: 'high',
      permissionMode: 'acceptEdits', allowedTools: [], strictMcp: true, maxMinutes: 0.02, sessionId: '11111111-1111-4111-8111-111111111111', createdAt: now,
    };
    const status: TaskStatus = { state: 'queued', queuedAt: now, updatedAt: now, sessionEstablished: false, turns: 0, activeMs: 0, costUsd: 0, claudeTurns: 0, eventCount: 0 };
    await store.create(meta, status, { text: 'SLEEP:60000 timeout', interrupt: false, from: 'x', ts: now });
    await runTask({ taskDir: store.dir(id), claudeBin: fakeClaude, pollMs: 100, killGraceMs: 500 });
    const final = (await store.getStatus(id))!;
    expect(final.state).toBe('timed_out');
    expect(final.error).toContain('max_minutes');
  });

  it('reports a missing claude binary clearly', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cc-mcp-runner-'));
    const store = new TaskStore(dataDir);
    const cwd = join(dataDir, 'work');
    mkdirSync(cwd);
    const id = 't_0000000002abc';
    const now = new Date().toISOString();
    const meta: TaskMeta = {
      id, owner: 'x', tags: [], prompt: 'hi', workspace: 'research', cwd, model: 'opus', effort: 'high',
      permissionMode: 'acceptEdits', allowedTools: [], strictMcp: true, maxMinutes: 1, sessionId: '22222222-2222-4222-8222-222222222222', createdAt: now,
    };
    const status: TaskStatus = { state: 'queued', queuedAt: now, updatedAt: now, sessionEstablished: false, turns: 0, activeMs: 0, costUsd: 0, claudeTurns: 0, eventCount: 0 };
    await store.create(meta, status, { text: 'hi', interrupt: false, from: 'x', ts: now });
    await runTask({ taskDir: store.dir(id), claudeBin: '/nonexistent/claude' });
    const final = (await store.getStatus(id))!;
    expect(final.state).toBe('failed');
    expect(final.error).toContain('not found');
  });
});

describe('task policy', () => {
  it('only passes allowlisted environment to Claude Code', async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-test-token-value';
    process.env.ANTHROPIC_API_KEY = ['not', 'a', 'real', 'key'].join('-');
    try {
      srv = await startTestServer();
      const c = await srv.client(await srv.token('t'));
      const { data } = await c.call('ask', { prompt: 'env check', timeout_seconds: 20 });
      expect(data.state).toBe('completed');
      const call = srv.claudeCalls().find((x) => x.prompt.includes('env check'))!;
      expect(call.env.oauth).toBe('oauth-test-token-value');
      expect(call.env.apiKey).toBeNull();
      expect(call.env.leaked).toBeNull();
      expect(call.env.keys).toEqual([]);
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('enforces effort ceiling, model allowlist, time and budget limits', async () => {
    srv = await startTestServer({ CC_MCP_MAX_MINUTES_CEILING: '60' });
    const c = await srv.client(await srv.token('t'));
    expect((await c.raw.listTools()).tools.find((t) => t.name === 'start_task')!.inputSchema.properties!.effort).toMatchObject({ enum: ['low', 'medium', 'high'] });
    const high = await c.call('start_task', { prompt: 'x', effort: 'low', model: 'sonnet' });
    expect(high.isError).toBe(false);
    expect((await c.call('start_task', { prompt: 'x', max_minutes: 61 })).isError).toBe(true);
    const budget = await c.call('ask', { prompt: 'budgeted', max_budget_usd: 1.5, timeout_seconds: 20 });
    expect(budget.data.max_budget_usd).toBe(1.5);
    const call = srv.claudeCalls().find((x) => x.prompt.includes('budgeted'))!;
    expect(call.args[call.args.indexOf('--max-budget-usd') + 1]).toBe('1.50');
    expect(call.args[call.args.indexOf('--effort') + 1]).toBe('high');
  });

  it('denies path and repo_url tasks by default', async () => {
    srv = await startTestServer();
    const c = await srv.client(await srv.token('t'));
    const path = await c.call('start_task', { prompt: 'x', path: '/etc' });
    expect(path.isError).toBe(true);
    expect(path.text).toContain('disabled');
    const url = await c.call('start_task', { prompt: 'x', repo_url: 'https://github.com/aravhawk/cc-mcp' });
    expect(url.isError).toBe(true);
    expect(url.text).toContain('disabled');
  });

  it('runs in place inside an allowed root and in a worktree on request', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-roots-')));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'a.txt'), 'hello');
    git('add', '.');
    git('commit', '-qm', 'init');
    srv = await startTestServer({ CC_MCP_ALLOWED_ROOTS: root });
    const c = await srv.client(await srv.token('t'));

    const started = await c.call('start_task', { prompt: 'edit in place', path: repo });
    expect(started.data.workspace).toBe('path');
    expect(started.data.cwd).toBe(repo);
    const wt = await c.call('start_task', { prompt: 'isolated edit', path: repo, isolation: 'worktree' });
    expect(wt.data.workspace).toBe('worktree');
    expect(wt.data.cwd).toBe(join(srv.config.dataDir, 'worktrees', wt.data.id));
    await c.call('wait_task', { task_id: wt.data.id, timeout_seconds: 20 });
    const call = srv.claudeCalls().find((x) => x.prompt.includes('isolated edit'))!;
    expect(call.args[call.args.indexOf('--allowedTools') + 1]).toBe('Read,Glob,Grep,Edit,Write');
    expect(call.args).not.toContain('--append-system-prompt');
    expect(call.args[call.args.indexOf('--tools') + 1]).toBe('Read,Glob,Grep,Edit,Write');
    const outside = await c.call('start_task', { prompt: 'x', path: tmpdir() });
    expect(outside.isError).toBe(true);
    await c.call('wait_task', { task_id: started.data.id, timeout_seconds: 20 });
  });

  it('can share tasks between tokens when configured', async () => {
    srv = await startTestServer({ CC_MCP_SHARED_TASKS: 'true' });
    const a = await srv.client(await srv.token('a'));
    const b = await srv.client(await srv.token('b'));
    const { data } = await a.call('start_task', { prompt: 'shared' });
    expect((await b.call('get_task', { task_id: data.id })).isError).toBe(false);
    await a.call('wait_task', { task_id: data.id, timeout_seconds: 20 });
  });
});
