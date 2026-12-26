import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { onTestFinished, vi } from 'vitest';
import { EventLog } from '../src/tasks/eventlog.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/log.js';
import { runTask } from '../src/tasks/runner.js';
import { Scheduler } from '../src/tasks/scheduler.js';
import { processMatches } from '../src/util/process.js';
import { TaskStore } from '../src/tasks/store.js';
import type { TaskMeta, TaskStatus } from '../src/tasks/types.js';
import { taskView } from '../src/tasks/view.js';
import { fakeClaude, root, startTestServer, waitFor, type TestServer } from './helpers.js';

let srv: TestServer | undefined;
afterEach(async () => {
  await srv?.cleanup();
  srv = undefined;
});

describe('detached runner', () => {
  it('escalates signal cancellation when the child ignores SIGTERM', async () => {
    srv = await startTestServer();
    const c = await srv.client(await srv.token());
    const { data } = await c.call('start_task', { prompt: 'IGNORE_TERM SLEEP:15000' });
    const store = new TaskStore(srv.config.dataDir);
    await waitFor(async () => (await store.getStatus(data.id))?.sessionEstablished);
    const cancel = await c.call('cancel_task', { task_id: data.id });
    expect(cancel.data.state).toBe('cancelled');
  });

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
      allowedTools: [], maxMinutes: 0.02, sessionId: '11111111-1111-4111-8111-111111111111', createdAt: now,
    };
    const status: TaskStatus = { state: 'queued', queuedAt: now, updatedAt: now, sessionEstablished: false, turns: 0, costUsd: 0, eventCount: 0 };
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
      allowedTools: [], maxMinutes: 1, sessionId: '22222222-2222-4222-8222-222222222222', createdAt: now,
    };
    const status: TaskStatus = { state: 'queued', queuedAt: now, updatedAt: now, sessionEstablished: false, turns: 0, costUsd: 0, eventCount: 0 };
    await store.create(meta, status, { text: 'hi', interrupt: false, from: 'x', ts: now });
    await runTask({ taskDir: store.dir(id), claudeBin: '/nonexistent/claude' });
    const final = (await store.getStatus(id))!;
    expect(final.state).toBe('failed');
    expect(final.error).toContain('not found');
  });
});

describe('runner edge cases', () => {
  async function queued(prompt: string, seed: string) {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-runner-')));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const store = new TaskStore(dataDir);
    const cwd = join(dataDir, 'work');
    mkdirSync(cwd);
    const id = `t_00000000${seed}abc`;
    const now = new Date().toISOString();
    const meta: TaskMeta = {
      id, owner: 'x', tags: [], prompt, workspace: 'research', cwd, model: 'opus', effort: 'high',
      allowedTools: [], maxMinutes: 1, sessionId: randomUUID(), createdAt: now,
    };
    const status: TaskStatus = { state: 'queued', queuedAt: now, updatedAt: now, sessionEstablished: false, turns: 0, costUsd: 0, eventCount: 0 };
    await store.create(meta, status, { text: prompt, interrupt: false, from: 'x', ts: now });
    return { store, id, dataDir };
  }

  it('does not publish a queued task if its initial inbox write fails', async () => {
    const { store, id } = await queued('first', '10');
    const other = 't_0000000011abc';
    vi.spyOn(store, 'pushInbox').mockRejectedValueOnce(new Error('inbox unavailable'));
    const meta = { ...(await store.getMeta(id))!, id: other };
    await expect(store.create(meta, (await store.getStatus(id))!, { text: 'first', from: 'x', ts: meta.createdAt, interrupt: false }))
      .rejects.toThrow('inbox unavailable');
    expect(await store.getStatus(other)).toBeUndefined();
  });

  it('records the live child before the first heartbeat', async () => {
    const { store, id } = await queued('SLEEP:10000', '12');
    const run = runTask({ taskDir: store.dir(id), claudeBin: fakeClaude, heartbeatMs: 60000, pollMs: 20 });
    try {
      const status = await waitFor(async () => {
        const s = await store.getStatus(id);
        return s?.sessionEstablished && s;
      });
      expect(processMatches(status.claudePid, (await store.getMeta(id))!.sessionId)).toBe(true);
    } finally {
      await store.setCancelMarker(id);
      await run;
    }
  });

  it('finishes a successful turn even if a descendant inherited its pipes', async () => {
    const { store, id } = await queued('INHERITED_PIPE', '13');
    await store.updateMeta(id, (meta) => { meta.maxMinutes = 0.025; });
    await runTask({ taskDir: store.dir(id), claudeBin: fakeClaude, pollMs: 50, killGraceMs: 50 });
    expect(await store.getStatus(id)).toMatchObject({ state: 'completed', result: 'Answer: INHERITED_PIPE' });
  });

  it('flushes the transcript before publishing completion', async () => {
    const { store, id } = await queued('complete', '14');
    const flush = EventLog.prototype.flush;
    let stateAtFlush: string | undefined;
    const spy = vi.spyOn(EventLog.prototype, 'flush').mockImplementationOnce(async function (this: EventLog) {
      stateAtFlush = (await store.getStatus(id))?.state;
      await flush.call(this);
    });
    try {
      await runTask({ taskDir: store.dir(id), claudeBin: fakeClaude });
      expect(stateAtFlush).toBe('running');
      expect((await store.getStatus(id))?.state).toBe('completed');
    } finally {
      spy.mockRestore();
    }
  });

  it('counts a follow-up arriving while a failed turn flushes its transcript', async () => {
    const { store, id } = await queued('FAIL', '20');
    const flush = EventLog.prototype.flush;
    const spy = vi.spyOn(EventLog.prototype, 'flush').mockImplementationOnce(async function (this: EventLog) {
      await store.pushInbox(id, { text: 'late', from: 'x', ts: 'then', interrupt: false });
      await flush.call(this);
    });
    onTestFinished(() => { spy.mockRestore(); });
    await runTask({ taskDir: store.dir(id), claudeBin: fakeClaude });
    const drops: unknown[] = [];
    await store.scanEvents(id, ({ event }) => {
      if (event.subtype === 'messages_dropped') drops.push(event.count);
      return true;
    });
    expect(drops).toEqual([1]);
    expect(await store.readInbox(id)).toEqual([]);
  });

  it('keeps a resume queued when a scheduler read returns the previous run’s terminal status', async () => {
    const { store, id, dataDir } = await queued('resume', '21');
    const scheduler = new Scheduler(loadConfig({ CC_MCP_HOME: dataDir }), store, createLogger('silent'));
    await store.updateStatus(id, (s) => { s.state = 'completed'; });
    const read = store.getStatus.bind(store);
    const pending = vi.spyOn(store, 'getStatus').mockImplementationOnce(async () => {
      const finished = await read(id);
      await store.updateStatus(id, (s) => { s.state = 'queued'; });
      scheduler.enqueue(id);
      return finished;
    });
    scheduler.enqueue(id);
    await pending.mock.results[0]!.value;
    expect(await scheduler.queuedCount()).toBe(1);
  });

  it('rechecks a stale heartbeat under lock and keeps the refreshed runner in its slot', async () => {
    const { store, id, dataDir } = await queued('live', '15');
    await store.updateStatus(id, (s) => {
      s.state = 'running';
      s.heartbeatAt = new Date(0).toISOString();
    });
    const update = store.updateStatus.bind(store);
    const attempt = vi.spyOn(store, 'updateStatus').mockImplementationOnce(async (taskId, change) => {
      await update(id, (s) => { s.heartbeatAt = new Date().toISOString(); });
      return update(taskId, change);
    });
    const scheduler = new Scheduler(loadConfig({ CC_MCP_HOME: dataDir }), store, createLogger('silent'));
    try {
      await scheduler.start();
      const result = await waitFor(() => attempt.mock.results[0]);
      await result.value;
      expect((await store.getStatus(id))?.state).toBe('running');
    } finally {
      scheduler.stop();
    }
  });

  it.each(['lost runner', 'failed launch'])('discards the inbox and records the drop on a %s', async (failure) => {
    const { store, id, dataDir } = await queued('obsolete', '19');
    await store.appendEvent(id, { seq: 4, ts: 'then', event: { type: 'system' } });
    if (failure === 'lost runner') {
      await store.updateStatus(id, (s) => {
        s.state = 'running';
        s.heartbeatAt = new Date(0).toISOString();
      });
    } else {
      mkdirSync(store.logPath(id, 'runner.log'));
    }
    const scheduler = new Scheduler(loadConfig({ CC_MCP_HOME: dataDir }), store, createLogger('silent'));
    try {
      await scheduler.start();
      const final = await waitFor(async () => {
        const s = await store.getStatus(id);
        return s?.state === 'failed' && s;
      });
      expect(await store.readInbox(id)).toEqual([]);
      expect(final.eventCount).toBe(5);
      const log = await EventLog.open(store, id);
      expect(log.count).toBe(5);
    } finally {
      scheduler.stop();
    }
  });

  it.each(['NULL_LINE', 'unwritable stderr log'])('survives %s and persists the final result', async (prompt) => {
    const { store, id } = await queued(prompt, '16');
    if (prompt === 'unwritable stderr log') mkdirSync(store.logPath(id, 'stderr.log'));
    const runner = spawnSync(process.execPath, [join(root, 'dist/runner-main.js'), store.dir(id), fakeClaude], { encoding: 'utf8' });
    expect(runner.status, runner.stderr).toBe(0);
    expect(await store.getStatus(id)).toMatchObject({ state: 'completed', result: 'Answer: ' + prompt });
  });

  it('unregisters signal handlers when the initial status write fails', async () => {
    const { store, id } = await queued('start', '17');
    const signals = ['SIGTERM', 'SIGINT'] as const;
    const counts = () => signals.map((signal) => process.listenerCount(signal));
    const before = counts();
    const write = vi.spyOn(TaskStore.prototype, 'updateStatus').mockRejectedValueOnce(new Error('status unavailable'));
    try {
      await expect(runTask({ taskDir: store.dir(id), claudeBin: fakeClaude })).rejects.toThrow('status unavailable');
      expect(counts()).toEqual(before);
    } finally {
      write.mockRestore();
    }
  });

  it.each(['cancel before', 'cancel during', 'timeout during'])('handles %s repository preparation', async (when) => {
    const { store, id, dataDir } = await queued('clone', '18');
    await store.updateMeta(id, (meta) => {
      if (when === 'timeout during') meta.maxMinutes = 0.01;
      meta.workspace = 'repo_url';
      meta.repoUrl = 'https://example.com/owner/repo';
    });
    const started = join(dataDir, 'clone-started');
    const completed = join(dataDir, 'clone-completed');
    writeFileSync(join(dataDir, 'git'), `#!/usr/bin/env node
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(started)}, '');
      setTimeout(() => fs.writeFileSync(${JSON.stringify(completed)}, ''), 1500);
    `, { mode: 0o755 });
    vi.stubEnv('PATH', dataDir + ':' + process.env.PATH);
    try {
      if (when === 'cancel before') await store.setCancelMarker(id);
      const run = runTask({ taskDir: store.dir(id), claudeBin: fakeClaude, pollMs: 20, killGraceMs: 50 });
      if (when === 'cancel during') {
        await waitFor(() => existsSync(started));
        await store.setCancelMarker(id);
      }
      await run;
      expect(await store.getStatus(id)).toMatchObject({ state: when === 'timeout during' ? 'timed_out' : 'cancelled', turns: 0 });
      expect(existsSync(started)).toBe(when !== 'cancel before');
      expect(existsSync(completed)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports a subscription limit as such, with the reset time and how to continue', async () => {
    const { store, id } = await queued('USAGE_LIMIT', '03');
    await runTask({ taskDir: store.dir(id), claudeBin: fakeClaude });
    const final = (await store.getStatus(id))!;
    expect(final).toMatchObject({ state: 'failed', stopReason: 'usage_limit' });
    expect(final.error).toContain('resets 2026-01-01T00:00:00.000Z');
    expect(final.error).toContain('send_message');
  });

  it('recognises the 5-hour limit message and parses its reset time and timezone', async () => {
    const { store, id } = await queued('LIMIT_5H', '06');
    await runTask({ taskDir: store.dir(id), claudeBin: fakeClaude });
    const final = (await store.getStatus(id))!;
    expect(final).toMatchObject({ state: 'failed', stopReason: 'usage_limit', usageLimit: { limit: '5-hour limit', timezone: 'America/Chicago' } });
    const resetsAt = new Date(final.usageLimit!.resetsAt!);
    expect(resetsAt.getTime()).toBeGreaterThan(Date.now());
    expect(resetsAt.getTime()).toBeLessThanOrEqual(Date.now() + 24 * 3_600_000);
    const local = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).format(resetsAt);
    expect(local).toBe('10:20 PM');
    expect(final.error).toContain("You've hit your 5-hour limit");
    expect(final.error).toContain(`(resets ${final.usageLimit!.resetsAt})`);
    expect(final.error).toContain('send_message');
  });

  it('recognises a weekly limit worded with a curly apostrophe and a dated reset', async () => {
    const { store, id } = await queued('LIMIT_WEEKLY', '07');
    await runTask({ taskDir: store.dir(id), claudeBin: fakeClaude });
    const final = (await store.getStatus(id))!;
    expect(final).toMatchObject({ state: 'failed', stopReason: 'usage_limit', usageLimit: { limit: 'weekly limit', timezone: 'America/Chicago' } });
    const local = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(final.usageLimit!.resetsAt!));
    expect(local).toBe('Dec 3, 10:20 PM');
  });

  it('prefers the structured limit fields over the message text', async () => {
    const { store, id } = await queued('LIMIT_STRUCTURED', '08');
    await runTask({ taskDir: store.dir(id), claudeBin: fakeClaude });
    const final = (await store.getStatus(id))!;
    expect(final).toMatchObject({ state: 'failed', stopReason: 'usage_limit', usageLimit: { limit: 'weekly limit', resetsAt: '2026-12-23T04:26:40.000Z' } });
    expect(final.error).toContain('resets 2026-12-23T04:26:40.000Z');
  });

  it('exposes the limit in the task view', async () => {
    const { store, id } = await queued('LIMIT_5H', '09');
    await runTask({ taskDir: store.dir(id), claudeBin: fakeClaude });
    const view = taskView((await store.getMeta(id))!, (await store.getStatus(id))!);
    expect(view).toMatchObject({ stop_reason: 'usage_limit', usage_limit: { limit: '5-hour limit', timezone: 'America/Chicago' } });
  });

  it('honours a cancel that lands before the runner starts, without running Claude Code', async () => {
    const { store, id } = await queued('never run', '04');
    await store.setCancelMarker(id);
    await runTask({ taskDir: store.dir(id), claudeBin: '/nonexistent/claude' });
    expect(await store.getStatus(id)).toMatchObject({ state: 'cancelled', turns: 0 });
  });

  it('never kills a process that merely inherited a dead runner\'s pid', async () => {
    const { store, id, dataDir } = await queued('lost', '05');
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      await store.updateStatus(id, (s) => {
        s.state = 'running';
        s.runnerPid = bystander.pid;
        s.claudePid = bystander.pid;
        s.heartbeatAt = new Date(Date.now() - 3_600_000).toISOString();
      });
      const scheduler = new Scheduler(loadConfig({ CC_MCP_HOME: dataDir }), store, createLogger('silent'), { staleHeartbeatMs: 10 });
      await scheduler.start();
      await waitFor(async () => (await store.getStatus(id))?.state === 'failed');
      scheduler.stop();
      expect(processMatches(bystander.pid, 'setTimeout')).toBe(true);
      expect(bystander.exitCode).toBeNull();
    } finally {
      bystander.kill('SIGKILL');
    }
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
    srv = await startTestServer({ CC_MCP_MAX_MINUTES: '60' });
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
