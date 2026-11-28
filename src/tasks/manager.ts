import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { EFFORTS, modelAllowed, type Config, type Effort } from '../config.js';
import type { Audit } from '../audit.js';
import { UserError } from '../errors.js';
import type { Logger } from '../log.js';
import { sleep } from '../util/fs.js';
import { newTaskId, truncate } from '../util/misc.js';
import { buildChildEnv } from './env.js';
import { compactEvent } from './events.js';
import type { TaskStore } from './store.js';
import { isTerminal, type Principal, type TaskMeta, type TaskStatus } from './types.js';
import { resolveWorkspace } from './workspace.js';

export const STALE_HEARTBEAT_MS = 30_000;
const TAG_SHAPE = /^[A-Za-z0-9._:-]{1,32}$/;
const MAX_PROMPT_CHARS = 200_000;
const MAX_PENDING_MESSAGES = 20;

export interface StartInput {
  prompt: string;
  name?: string;
  tags?: string[];
  path?: string;
  repo_url?: string;
  isolation?: 'in_place' | 'worktree';
  model?: string;
  effort?: string;
  max_minutes?: number;
  max_budget_usd?: number;
}

export type MessageMode = 'auto' | 'join' | 'interrupt' | 'resume';

export interface ManagerOptions {
  runnerEntry?: string;
  pollMs?: number;
  staleHeartbeatMs?: number;
}

type View = Record<string, unknown>;

function validateName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const trimmed = name.trim();
  if (trimmed.length > 80) throw new UserError('name must be at most 80 characters');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new UserError('name must not contain control characters');
  return trimmed || undefined;
}

function validateTags(tags: string[] | undefined): string[] {
  const out = [...new Set((tags ?? []).map((t) => t.trim()).filter(Boolean))];
  if (out.length > 10) throw new UserError('at most 10 tags are allowed');
  for (const tag of out) if (!TAG_SHAPE.test(tag)) throw new UserError(`invalid tag "${tag}" (use 1-32 characters of letters, digits, . _ : -)`);
  return out;
}

export class TaskManager {
  private readonly active = new Set<string>();
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private readonly runnerEntry: string;
  private readonly pollMs: number;
  private readonly staleMs: number;

  constructor(
    readonly config: Config,
    readonly store: TaskStore,
    private readonly audit: Audit,
    private readonly log: Logger,
    opts: ManagerOptions = {},
  ) {
    this.runnerEntry = opts.runnerEntry ?? fileURLToPath(new URL('../runner-main.js', import.meta.url));
    this.pollMs = opts.pollMs ?? 500;
    this.staleMs = opts.staleHeartbeatMs ?? STALE_HEARTBEAT_MS;
  }

  async init(): Promise<void> {
    await this.store.init();
    for (const id of await this.store.listIds()) {
      const status = await this.store.getStatus(id);
      if (status && !isTerminal(status.state)) this.active.add(id);
    }
  }

  startScheduler(intervalMs = 1000): void {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
    void this.tick();
  }

  stopScheduler(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private launch(id: string): number {
    const dir = this.store.dir(id);
    const fd = openSync(this.store.logPath(id, 'runner.log'), 'a', 0o600);
    try {
      const child = spawn(process.execPath, [this.runnerEntry, dir, this.config.claudeBin], {
        cwd: dir,
        detached: true,
        stdio: ['ignore', fd, fd],
        env: buildChildEnv(process.env, this.config.passEnv),
      });
      child.on('error', (err) => this.log.error('runner spawn error', { task: id, error: err.message }));
      child.unref();
      if (!child.pid) throw new Error('runner failed to spawn');
      return child.pid;
    } finally {
      closeSync(fd);
    }
  }

  /** One scheduler pass: reap dead runners and start queued tasks up to max_concurrent. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      let running = 0;
      const queued: Array<{ id: string; queuedAt: string }> = [];
      for (const id of [...this.active]) {
        const status = await this.store.getStatus(id);
        if (!status || isTerminal(status.state)) {
          this.active.delete(id);
          continue;
        }
        if (status.state === 'queued') {
          queued.push({ id, queuedAt: status.queuedAt });
          continue;
        }
        const beat = Date.parse(status.heartbeatAt ?? status.updatedAt);
        if (Date.now() - beat > this.staleMs) {
          await this.reap(id);
          continue;
        }
        running += 1;
      }
      queued.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
      for (const { id } of queued.slice(0, Math.max(0, this.config.maxConcurrent - running))) {
        await this.store
          .updateStatus(id, (s) => {
            if (s.state !== 'queued') return;
            const pid = this.launch(id);
            s.state = 'running';
            s.runnerPid = pid;
            s.heartbeatAt = new Date().toISOString();
            s.startedAt = s.startedAt ?? s.heartbeatAt;
          })
          .catch(async (err: Error) => {
            this.log.error('failed to launch task', { task: id, error: err.message });
            await this.store.updateStatus(id, (s) => {
              s.state = 'failed';
              s.error = 'could not launch runner';
              s.finishedAt = new Date().toISOString();
            });
          });
      }
    } catch (err) {
      this.log.error('scheduler tick failed', { error: (err as Error).message });
    } finally {
      this.ticking = false;
    }
  }

  private async reap(id: string): Promise<void> {
    const status = await this.store.getStatus(id);
    for (const pid of [status?.claudePid, status?.runnerPid]) {
      if (!pid) continue;
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    await this.store.updateStatus(id, (s) => {
      if (s.state !== 'running') return;
      s.state = 'failed';
      s.error = 'runner process disappeared (host restarted or process was killed); send a message to resume the session';
      s.stopReason = 'runner_lost';
      s.finishedAt = new Date().toISOString();
      delete s.runnerPid;
      delete s.claudePid;
    });
    this.active.delete(id);
    this.log.warn('reaped lost runner', { task: id });
  }

  private async load(principal: Principal, id: string): Promise<{ meta: TaskMeta; status: TaskStatus }> {
    let meta: TaskMeta | undefined;
    let status: TaskStatus | undefined;
    try {
      [meta, status] = await Promise.all([this.store.getMeta(id), this.store.getStatus(id)]);
    } catch {
      throw new UserError('task not found');
    }
    if (!meta || !status || (!this.config.sharedTasks && meta.owner !== principal.label)) throw new UserError('task not found');
    return { meta, status };
  }

  private async queuedCount(): Promise<number> {
    let count = 0;
    for (const id of this.active) if ((await this.store.getStatus(id))?.state === 'queued') count += 1;
    return count;
  }

  view(meta: TaskMeta, status: TaskStatus, opts: { resultMaxChars?: number; brief?: boolean } = {}): View {
    const resultMax = opts.resultMaxChars ?? 50_000;
    const base: View = {
      id: meta.id,
      name: meta.name ?? null,
      tags: meta.tags,
      state: status.state,
      workspace: meta.workspace,
      model: meta.model,
      effort: meta.effort,
      created_at: meta.createdAt,
      started_at: status.startedAt ?? null,
      finished_at: status.finishedAt ?? null,
      turns: status.turns,
      cost_usd: Number(status.costUsd.toFixed(4)),
      prompt_preview: truncate(meta.prompt, 200),
    };
    if (opts.brief) return base;
    return {
      ...base,
      cwd: meta.cwd,
      session_id: meta.sessionId,
      event_count: status.eventCount,
      max_minutes: meta.maxMinutes,
      ...(meta.maxBudgetUsd !== undefined ? { max_budget_usd: meta.maxBudgetUsd } : {}),
      ...(status.result !== undefined ? { result: truncate(status.result, resultMax), result_chars: status.result.length } : {}),
      ...(status.error ? { error: status.error } : {}),
      ...(status.stopReason ? { stop_reason: status.stopReason } : {}),
    };
  }

  async start(principal: Principal, input: StartInput): Promise<View> {
    const prompt = input.prompt?.trim();
    if (!prompt) throw new UserError('prompt must not be empty');
    if (prompt.length > MAX_PROMPT_CHARS) throw new UserError(`prompt is too long (max ${MAX_PROMPT_CHARS} characters)`);
    const cfg = this.config;

    const name = validateName(input.name);
    const tags = validateTags(input.tags);

    const model = input.model ?? cfg.defaultModel;
    if (!modelAllowed(cfg, model)) throw new UserError(`model "${model}" is not allowed (allowed: ${cfg.allowedModels.join(', ')})`);

    const effort = (input.effort ?? cfg.defaultEffort) as Effort;
    if (!EFFORTS.includes(effort)) throw new UserError(`effort must be one of ${EFFORTS.join(', ')}`);
    if (EFFORTS.indexOf(effort) > EFFORTS.indexOf(cfg.maxEffort)) throw new UserError(`effort "${effort}" exceeds this server's limit (${cfg.maxEffort})`);

    const maxMinutes = input.max_minutes ?? cfg.defaultMaxMinutes;
    if (!Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > cfg.maxMinutesCeiling) {
      throw new UserError(`max_minutes must be an integer between 1 and ${cfg.maxMinutesCeiling}`);
    }
    const maxBudgetUsd = input.max_budget_usd ?? cfg.maxBudgetUsd;
    if (maxBudgetUsd !== undefined && (!(maxBudgetUsd > 0) || (cfg.maxBudgetUsd !== undefined && maxBudgetUsd > cfg.maxBudgetUsd))) {
      throw new UserError(`max_budget_usd must be greater than 0${cfg.maxBudgetUsd !== undefined ? ` and at most ${cfg.maxBudgetUsd}` : ''}`);
    }

    if ((await this.queuedCount()) >= cfg.maxQueue) throw new UserError('the task queue is full; try again later');

    const id = newTaskId();
    const ws = await resolveWorkspace(cfg, id, name, input);
    const now = new Date().toISOString();
    const meta: TaskMeta = {
      id,
      owner: principal.label,
      ...(name ? { name } : {}),
      tags,
      prompt,
      workspace: ws.workspace,
      cwd: ws.cwd,
      ...(ws.source ? { source: ws.source } : {}),
      model,
      effort,
      permissionMode: cfg.permissionMode,
      allowedTools: ws.workspace === 'research' ? cfg.researchTools : cfg.repoTools,
      strictMcp: !cfg.inheritMcp,
      maxMinutes,
      ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
      sessionId: randomUUID(),
      createdAt: now,
    };
    const status: TaskStatus = {
      state: 'queued',
      queuedAt: now,
      updatedAt: now,
      sessionEstablished: false,
      turns: 0,
      activeMs: 0,
      costUsd: 0,
      claudeTurns: 0,
      eventCount: 0,
    };
    await this.store.create(meta, status, { text: prompt, interrupt: false, from: principal.label, ts: now });
    this.active.add(id);
    this.audit.log('task_start', {
      task: id,
      token_id: principal.tokenId,
      token_label: principal.label,
      workspace: ws.workspace,
      model,
      effort,
      max_minutes: maxMinutes,
      prompt_chars: prompt.length,
    });
    void this.tick();
    return this.view(meta, status);
  }

  async get(principal: Principal, id: string, resultMaxChars?: number): Promise<View> {
    const { meta, status } = await this.load(principal, id);
    const view = this.view(meta, status, { resultMaxChars });
    if (status.state === 'queued') {
      const ahead = await this.queuePosition(id);
      view.queue_position = ahead;
    }
    return view;
  }

  private async queuePosition(id: string): Promise<number> {
    const mine = (await this.store.getStatus(id))?.queuedAt ?? '';
    let ahead = 0;
    for (const other of this.active) {
      if (other === id) continue;
      const s = await this.store.getStatus(other);
      if (s?.state === 'queued' && s.queuedAt < mine) ahead += 1;
    }
    return ahead + 1;
  }

  async wait(principal: Principal, id: string, timeoutSeconds: number, signal?: AbortSignal, resultMaxChars?: number): Promise<View> {
    const limitMs = Math.min(Math.max(timeoutSeconds, 0), this.config.maxWaitSeconds) * 1000;
    const deadline = Date.now() + limitMs;
    for (;;) {
      const { meta, status } = await this.load(principal, id);
      if (isTerminal(status.state) || Date.now() >= deadline || signal?.aborted) {
        return { ...this.view(meta, status, { resultMaxChars }), timed_out: !isTerminal(status.state) };
      }
      await sleep(Math.min(this.pollMs, Math.max(10, deadline - Date.now())));
    }
  }

  async list(principal: Principal, opts: { state?: string; tag?: string; limit?: number; offset?: number } = {}): Promise<{ tasks: View[]; total: number }> {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    const offset = Math.max(opts.offset ?? 0, 0);
    const matches: View[] = [];
    for (const id of (await this.store.listIds()).slice(0, 2000)) {
      const [meta, status] = await Promise.all([this.store.getMeta(id), this.store.getStatus(id)]);
      if (!meta || !status) continue;
      if (!this.config.sharedTasks && meta.owner !== principal.label) continue;
      if (opts.state && status.state !== opts.state) continue;
      if (opts.tag && !meta.tags.includes(opts.tag)) continue;
      matches.push(this.view(meta, status, { brief: true }));
    }
    return { tasks: matches.slice(offset, offset + limit), total: matches.length };
  }

  async search(principal: Principal, query: string, opts: { limit?: number; tag?: string } = {}): Promise<{ results: View[]; scanned: number }> {
    const terms = [...query.toLowerCase().matchAll(/"([^"]+)"|(\S+)/g)].map((m) => (m[1] ?? m[2]) as string).filter(Boolean);
    if (terms.length === 0) throw new UserError('query must not be empty');
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
    const results: Array<{ score: number; view: View; snippets: string[] }> = [];
    let scanned = 0;
    for (const id of (await this.store.listIds()).slice(0, 500)) {
      const [meta, status] = await Promise.all([this.store.getMeta(id), this.store.getStatus(id)]);
      if (!meta || !status) continue;
      if (!this.config.sharedTasks && meta.owner !== principal.label) continue;
      if (opts.tag && !meta.tags.includes(opts.tag)) continue;
      scanned += 1;
      const transcript = await this.store.readSearchText(id);
      const fields: Array<[string, number]> = [
        [(meta.name ?? '') + ' ' + meta.tags.join(' '), 5],
        [meta.prompt, 2],
        [status.result ?? '', 2],
        [transcript, 1],
      ];
      const lowered = fields.map(([text, weight]) => [text.toLowerCase(), weight, text] as const);
      const everywhere = lowered.map(([l]) => l).join('\n');
      if (!terms.every((t) => everywhere.includes(t))) continue;
      let score = 0;
      for (const term of terms) {
        for (const [l, weight] of lowered) score += weight * Math.min(l.split(term).length - 1, 10);
      }
      const snippets: string[] = [];
      for (const [l, , original] of lowered) {
        const at = l.indexOf(terms[0] as string);
        if (at < 0 || snippets.length >= 2) continue;
        snippets.push(original.slice(Math.max(0, at - 80), at + 160).replace(/\s+/g, ' ').trim());
      }
      results.push({ score, view: this.view(meta, status, { brief: true }), snippets });
    }
    results.sort((a, b) => b.score - a.score || String(b.view.created_at).localeCompare(String(a.view.created_at)));
    return { results: results.slice(0, limit).map((r) => ({ ...r.view, score: r.score, snippets: r.snippets })), scanned };
  }

  async update(
    principal: Principal,
    id: string,
    patch: { name?: string | null; tags?: string[]; add_tags?: string[]; remove_tags?: string[] },
  ): Promise<View> {
    await this.load(principal, id);
    const name = patch.name === null ? null : validateName(patch.name);
    const setTags = patch.tags ? validateTags(patch.tags) : undefined;
    const add = validateTags(patch.add_tags);
    const remove = new Set(patch.remove_tags ?? []);
    await this.store.updateMeta(id, (meta) => {
      if (name === null) delete meta.name;
      else if (patch.name !== undefined) {
        if (name) meta.name = name;
        else delete meta.name;
      }
      let tags = setTags ?? meta.tags;
      tags = [...new Set([...tags, ...add])].filter((t) => !remove.has(t));
      if (tags.length > 10) throw new UserError('at most 10 tags are allowed');
      meta.tags = tags;
    });
    this.audit.log('task_update', { task: id, token_id: principal.tokenId, token_label: principal.label, renamed: patch.name !== undefined });
    return this.get(principal, id);
  }

  async cancel(principal: Principal, id: string): Promise<View> {
    const { status } = await this.load(principal, id);
    this.audit.log('task_cancel', { task: id, token_id: principal.tokenId, token_label: principal.label, state_before: status.state });
    if (isTerminal(status.state)) return { ...(await this.get(principal, id)), note: 'task was already finished' };

    const cancelledNow = await this.store.updateStatus(id, async (s) => {
      if (s.state === 'queued') {
        s.state = 'cancelled';
        s.finishedAt = new Date().toISOString();
        await this.store.removeInbox(id, (await this.store.readInbox(id)).map((m) => m.name));
        return true;
      }
      return false;
    });
    if (cancelledNow) return this.get(principal, id);

    await this.store.setCancelMarker(id);
    const current = await this.store.getStatus(id);
    if (current?.runnerPid) {
      try {
        process.kill(current.runnerPid, 'SIGTERM');
      } catch {
        await this.reapAsCancelled(id);
      }
    }
    const waited = await this.wait(principal, id, 8);
    if (waited.timed_out) await this.reapAsCancelled(id, true);
    return this.get(principal, id);
  }

  private async reapAsCancelled(id: string, onlyIfStale = false): Promise<void> {
    await this.store.updateStatus(id, (s) => {
      if (isTerminal(s.state)) return;
      if (onlyIfStale && Date.now() - Date.parse(s.heartbeatAt ?? s.updatedAt) < this.staleMs) return;
      for (const pid of [s.claudePid, s.runnerPid]) {
        if (!pid) continue;
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
      s.state = 'cancelled';
      s.finishedAt = new Date().toISOString();
      delete s.runnerPid;
      delete s.claudePid;
    });
  }

  async sendMessage(principal: Principal, id: string, text: string, mode: MessageMode = 'auto'): Promise<View> {
    const message = text?.trim();
    if (!message) throw new UserError('message must not be empty');
    if (message.length > MAX_PROMPT_CHARS) throw new UserError(`message is too long (max ${MAX_PROMPT_CHARS} characters)`);
    await this.load(principal, id);
    const queuedNow = (await this.queuedCount());

    const action = await this.store.updateStatus(id, async (s) => {
      const pending = (await this.store.readInbox(id)).length;
      if (pending >= MAX_PENDING_MESSAGES) throw new UserError('too many pending messages for this task');
      const entry = { text: message, from: principal.label, ts: new Date().toISOString() };
      if (!isTerminal(s.state)) {
        if (mode === 'resume') throw new UserError('task is still active; use mode "join" or "interrupt"');
        const interrupt = mode === 'interrupt' && s.state === 'running';
        await this.store.pushInbox(id, { ...entry, interrupt });
        return interrupt ? 'interrupting' : 'queued_for_next_turn';
      }
      if (mode === 'join') throw new UserError('task is not running; use mode "resume" or "auto" to start a new turn in the same session');
      if (queuedNow >= this.config.maxQueue) throw new UserError('the task queue is full; try again later');
      await this.store.pushInbox(id, { ...entry, interrupt: false });
      await rm(this.store.cancelMarker(id), { force: true });
      s.state = 'queued';
      s.queuedAt = entry.ts;
      return 'resumed';
    });
    if (action === 'resumed') {
      this.active.add(id);
      void this.tick();
    }
    this.audit.log('task_message', { task: id, token_id: principal.tokenId, token_label: principal.label, mode, action, chars: message.length });
    return { ...(await this.get(principal, id)), action };
  }

  async events(
    principal: Principal,
    id: string,
    opts: { after?: number; limit?: number; format?: 'compact' | 'raw'; types?: string[]; max_chars?: number; tail?: boolean },
  ): Promise<View> {
    const { status } = await this.load(principal, id);
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 200);
    const maxChars = Math.min(Math.max(opts.max_chars ?? 2000, 100), 50_000);
    const format = opts.format ?? 'compact';
    const render = (e: { seq: number; ts: string; event: Record<string, unknown> }) => (format === 'raw' ? e : compactEvent(e, maxChars));
    const wanted = opts.types?.length ? new Set(opts.types) : undefined;
    const keep = (r: Record<string, unknown>) => !wanted || wanted.has(String(r.type));

    if (opts.tail) {
      const { events, total } = await this.store.readTail(id, limit * 4);
      const rendered = events.map((e) => render(e) as Record<string, unknown>).filter(keep).slice(-limit);
      return { events: rendered, total, state: status.state };
    }
    let cursor = Math.max(opts.after ?? 0, 0);
    const out: Record<string, unknown>[] = [];
    let hasMore = false;
    scan: for (;;) {
      const batch = await this.store.readEvents(id, cursor, 200);
      for (const e of batch.events) {
        const r = render(e) as Record<string, unknown>;
        if (!keep(r)) {
          cursor = e.seq;
          continue;
        }
        if (out.length >= limit) {
          hasMore = true;
          break scan;
        }
        out.push(r);
        cursor = e.seq;
      }
      if (!batch.hasMore) break;
    }
    return { events: out, next_after: cursor, has_more: hasMore, state: status.state };
  }
}
