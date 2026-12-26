import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { Audit } from '../audit.js';
import type { Principal } from '../auth/store.js';
import type { Config } from '../config.js';
import { UserError } from '../errors.js';
import type { Logger } from '../log.js';
import { sleep } from '../util/fs.js';
import { processMatches } from '../util/process.js';
import { dropPendingMessages } from './eventlog.js';
import { pageEvents, type EventPageOptions } from './events.js';
import { Scheduler, type SchedulerOptions } from './scheduler.js';
import { parseQuery, searchTasks } from './search.js';
import type { QueueStore } from './queue.js';
import { newTaskId } from './store.js';
import { isTerminal, type TaskMeta, type TaskStatus } from './types.js';
import { MAX_TAGS, resolveLimits, validateName, validateTags } from './validate.js';
import { taskView, type View } from './view.js';
import { resolveWorkspace, type WorkspaceRequest } from './workspace.js';

const MAX_TEXT_CHARS = 200_000;
const MAX_PENDING_MESSAGES = 20;
const LIST_SCAN_LIMIT = 2000;

export interface StartInput extends WorkspaceRequest {
  prompt: string;
  name?: string;
  tags?: string[];
  model?: string;
  effort?: string;
  max_minutes?: number;
  max_budget_usd?: number;
}

export type MessageMode = 'auto' | 'join' | 'interrupt' | 'resume';

export interface ManagerOptions extends SchedulerOptions {
  pollMs?: number;
}

const who = (p: Principal) => ({ token_id: p.tokenId, token_label: p.label });

function requireText(value: string | undefined, what: string): string {
  const text = value?.trim();
  if (!text) throw new UserError(`${what} must not be empty`);
  if (text.length > MAX_TEXT_CHARS) throw new UserError(`${what} is too long (max ${MAX_TEXT_CHARS} characters)`);
  return text;
}

/** The task API behind the MCP tools: validation, ownership, and the queue/message state machine. */
export class TaskManager {
  private readonly scheduler: Scheduler;
  private readonly pollMs: number;

  constructor(
    private readonly config: Config,
    private readonly store: QueueStore,
    private readonly audit: Audit,
    log: Logger,
    opts: ManagerOptions = {},
  ) {
    this.scheduler = new Scheduler(config, store, log, opts);
    this.pollMs = opts.pollMs ?? 500;
  }

  async start(): Promise<void> {
    await this.store.init();
    await this.scheduler.start();
  }

  stop(): void {
    this.scheduler.stop();
  }

  async create(principal: Principal, input: StartInput): Promise<View> {
    const prompt = requireText(input.prompt, 'prompt');
    const name = input.name === undefined ? undefined : validateName(input.name);
    const tags = validateTags(input.tags);
    const limits = resolveLimits(this.config, input);

    const id = newTaskId();
    const { meta, status } = await this.store.withAdmission(id, async (reserve) => {
      await reserve();
      const ws = await resolveWorkspace(this.config, id, name, input);
      const now = new Date().toISOString();
      const meta: TaskMeta = {
        id,
        owner: principal.label,
        ...(name ? { name } : {}),
        tags,
        prompt,
        workspace: ws.workspace,
        cwd: ws.cwd,
        ...(ws.repoUrl ? { repoUrl: ws.repoUrl } : {}),
        ...limits,
        allowedTools: ws.workspace === 'research' ? this.config.researchTools : this.config.repoTools,
        sessionId: randomUUID(),
        createdAt: now,
      };
      const status: TaskStatus = { state: 'queued', queuedAt: now, updatedAt: now, sessionEstablished: false, turns: 0, costUsd: 0, eventCount: 0 };
      await this.store.create(meta, status, { text: prompt, interrupt: false, from: principal.label, ts: now });
      return { meta, status };
    });
    this.scheduler.enqueue(id);
    this.audit.log('task_start', { task: id, ...who(principal), workspace: meta.workspace, model: meta.model, effort: meta.effort, max_minutes: meta.maxMinutes, prompt_chars: prompt.length });
    return taskView(meta, status);
  }

  async get(principal: Principal, id: string, resultMaxChars?: number): Promise<View> {
    const { meta, status } = await this.load(principal, id);
    const view = taskView(meta, status, { resultMaxChars });
    if (status.state === 'queued') view.queue_position = await this.store.queuePosition(id, status.queuedAt);
    return view;
  }

  async wait(principal: Principal, id: string, timeoutSeconds: number, signal?: AbortSignal, resultMaxChars?: number): Promise<View> {
    const deadline = Date.now() + Math.min(Math.max(timeoutSeconds, 0), this.config.maxWaitSeconds) * 1000;
    for (;;) {
      const { meta, status } = await this.load(principal, id);
      const done = isTerminal(status.state);
      if (done || Date.now() >= deadline || signal?.aborted) return { ...taskView(meta, status, { resultMaxChars }), timed_out: !done };
      await sleep(Math.min(this.pollMs, Math.max(10, deadline - Date.now())));
    }
  }

  async list(principal: Principal, opts: { state?: string; tag?: string; limit?: number; offset?: number } = {}): Promise<{ tasks: View[]; total: number }> {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    const offset = Math.max(opts.offset ?? 0, 0);
    const rows: View[] = [];
    for await (const { meta, status } of this.store.entries(LIST_SCAN_LIMIT)) {
      if (!this.canAccess(principal, meta) || (opts.state && status.state !== opts.state) || (opts.tag && !meta.tags.includes(opts.tag))) continue;
      rows.push(taskView(meta, status, { brief: true }));
    }
    return { tasks: rows.slice(offset, offset + limit), total: rows.length };
  }

  search(principal: Principal, query: string, opts: { limit?: number; tag?: string } = {}) {
    const terms = parseQuery(query);
    if (terms.length === 0) throw new UserError('query must not be empty');
    return searchTasks(this.store, {
      terms,
      tag: opts.tag,
      limit: Math.min(Math.max(opts.limit ?? 10, 1), 50),
      visible: (meta) => this.canAccess(principal, meta),
    });
  }

  async update(principal: Principal, id: string, patch: { name?: string; tags?: string[]; add_tags?: string[]; remove_tags?: string[] }): Promise<View> {
    await this.load(principal, id);
    const name = patch.name === undefined ? undefined : validateName(patch.name);
    const replacement = patch.tags && validateTags(patch.tags);
    const added = validateTags(patch.add_tags);
    const removed = new Set(patch.remove_tags);
    await this.store.updateMeta(id, (meta) => {
      if (patch.name !== undefined) {
        if (name) meta.name = name;
        else delete meta.name;
      }
      const tags = [...new Set([...(replacement ?? meta.tags), ...added])].filter((t) => !removed.has(t));
      if (tags.length > MAX_TAGS) throw new UserError(`at most ${MAX_TAGS} tags are allowed`);
      meta.tags = tags;
    });
    this.audit.log('task_update', { task: id, ...who(principal), renamed: patch.name !== undefined });
    return this.get(principal, id);
  }

  async cancel(principal: Principal, id: string): Promise<View> {
    const { status } = await this.load(principal, id);
    this.audit.log('task_cancel', { task: id, ...who(principal), state_before: status.state });
    if (isTerminal(status.state)) return { ...(await this.get(principal, id)), note: 'task was already finished' };

    const wasQueued = await this.store.updateStatus(id, async (s) => {
      if (s.state !== 'queued') return false;
      s.state = 'cancelled';
      s.finishedAt = new Date().toISOString();
      await dropPendingMessages(this.store, id, s);
      return true;
    });
    if (wasQueued) return this.get(principal, id);

    // Ask the runner to stop; if it is gone or does not answer, mark the task cancelled ourselves.
    await this.store.setCancelMarker(id);
    const runnerPid = (await this.store.getStatus(id))?.runnerPid;
    try {
      if (!processMatches(runnerPid, id)) throw new Error('runner is gone');
      process.kill(runnerPid!, 'SIGTERM');
    } catch {
      await this.scheduler.forceCancel(id);
    }
    if ((await this.wait(principal, id, 8)).timed_out) await this.scheduler.forceCancel(id, true);
    return this.get(principal, id);
  }

  async sendMessage(principal: Principal, id: string, text: string, mode: MessageMode = 'auto'): Promise<View> {
    const message = requireText(text, 'message');
    await this.load(principal, id);

    const action = await this.store.withAdmission(id, (reserve) => this.store.updateStatus(id, async (s) => {
      const entry = { text: message, from: principal.label, ts: new Date().toISOString() };
      if (!isTerminal(s.state)) {
        if ((await this.store.inboxNames(id)).length >= MAX_PENDING_MESSAGES) throw new UserError('too many pending messages for this task');
        if (mode === 'resume') throw new UserError('task is still active; use mode "join" or "interrupt"');
        const interrupt = mode === 'interrupt' && s.state === 'running';
        await this.store.pushInbox(id, { ...entry, interrupt });
        return interrupt ? 'interrupting' : 'queued_for_next_turn';
      }
      if (mode === 'join') throw new UserError('task is not running; use mode "resume" or "auto" to start a new turn in the same session');
      await reserve();
      // Older servers could leave a full inbox behind after losing a runner.
      await dropPendingMessages(this.store, id, s);
      await this.store.pushInbox(id, { ...entry, interrupt: false });
      await rm(this.store.cancelMarker(id), { force: true });
      s.state = 'queued';
      s.queuedAt = entry.ts;
      return 'resumed';
    }));
    if (action === 'resumed') this.scheduler.enqueue(id);
    this.audit.log('task_message', { task: id, ...who(principal), mode, action, chars: message.length });
    return { ...(await this.get(principal, id)), action };
  }

  async events(principal: Principal, id: string, opts: EventPageOptions): Promise<View> {
    const { status } = await this.load(principal, id);
    return { ...(await pageEvents(this.store, id, opts)), state: status.state };
  }

  private canAccess(principal: Principal, meta: TaskMeta): boolean {
    return this.config.sharedTasks || meta.owner === principal.label;
  }

  /** Missing and foreign tasks look identical, so ids cannot be probed. */
  private async load(principal: Principal, id: string): Promise<{ meta: TaskMeta; status: TaskStatus }> {
    const [meta, status] = await Promise.all([this.store.getMeta(id), this.store.getStatus(id)]).catch(() => []);
    if (!meta || !status || !this.canAccess(principal, meta)) throw new UserError('task not found');
    return { meta, status };
  }
}
