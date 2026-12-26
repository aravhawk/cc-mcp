import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { redact, safeError } from '../redact.js';
import { killGroup } from '../util/process.js';
import { buildClaudeArgs } from './claude.js';
import { EventLog } from './eventlog.js';
import { TaskStore } from './store.js';
import type { TaskMeta, TaskState, UsageLimit } from './types.js';
import { detectUsageLimit, structuredLimit, type StructuredLimit } from './usage-limit.js';

const MAX_STDERR_LOG_BYTES = 1_000_000;

export interface RunnerOptions {
  taskDir: string;
  claudeBin: string;
  heartbeatMs?: number;
  pollMs?: number;
  killGraceMs?: number;
}

interface ResultEvent {
  result?: string;
  is_error?: boolean;
  subtype?: string;
  terminal_reason?: string;
  total_cost_usd?: number;
}

interface TurnResult {
  outcome: 'ok' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted';
  result?: string;
  error?: string;
  stopReason?: string;
  usageLimit?: UsageLimit;
}

function assistantText(event: Record<string, unknown>): string {
  const content = (event.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: 'text'; text: string } => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/**
 * Supervises one task. It runs detached from the server and talks to it only through the task directory
 * (status.json, inbox/, cancel marker), so a server restart never interrupts a task. Each loop iteration
 * takes the queued messages, runs one Claude Code turn with them, and stops when the inbox stays empty.
 */
class TaskRunner {
  private terminate?: () => void;
  private cancelRequested = false;
  private readonly runStart = Date.now();
  private readonly heartbeatMs: number;
  private readonly pollMs: number;
  private readonly killGraceMs: number;

  private constructor(
    private readonly opts: RunnerOptions,
    private readonly store: TaskStore,
    private readonly meta: TaskMeta,
    private readonly log: EventLog,
  ) {
    this.heartbeatMs = opts.heartbeatMs ?? 5000;
    this.pollMs = opts.pollMs ?? 500;
    this.killGraceMs = opts.killGraceMs ?? 5000;
  }

  static async open(opts: RunnerOptions): Promise<TaskRunner> {
    const id = basename(opts.taskDir);
    const store = new TaskStore(dirname(dirname(opts.taskDir)));
    const meta = await store.getMeta(id);
    if (!meta) throw new Error(`task ${id} has no meta.json`);
    return new TaskRunner(opts, store, meta, await EventLog.open(store, id));
  }

  private get id(): string {
    return this.meta.id;
  }

  async run(): Promise<void> {
    const onSignal = () => {
      this.cancelRequested = true;
      this.terminate?.();
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    try {
      await this.supervise();
    } finally {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
      await this.log.flush();
    }
  }

  private async supervise(): Promise<void> {
    await this.store.updateStatus(this.id, (s) => {
      s.state = 'running';
      s.runnerPid = process.pid;
      s.startedAt = s.heartbeatAt = new Date().toISOString();
      for (const key of ['finishedAt', 'error', 'stopReason', 'usageLimit', 'result'] as const) delete s[key];
    });
    const heartbeat = setInterval(() => {
      this.store
        .updateStatus(this.id, (s) => {
          if (s.state !== 'running' || s.runnerPid !== process.pid) return;
          s.heartbeatAt = new Date().toISOString();
          s.eventCount = this.log.count;
        })
        .catch(() => undefined);
    }, this.heartbeatMs);

    try {
      if (this.cancelRequested || existsSync(this.store.cancelMarker(this.id))) return await this.finish('cancelled');
      const clone = await this.cloneIfNeeded();
      if (this.cancelRequested) await this.finish('cancelled');
      else if (clone?.timedOut) await this.finish('timed_out', { error: `exceeded max_minutes (${this.meta.maxMinutes})` });
      else if (clone?.error) await this.finish('failed', { error: clone.error, stopReason: 'prepare_failed' });
      else await this.loop();
    } catch (err) {
      await this.finish('failed', { error: `runner error: ${safeError(err)}`, stopReason: 'runner_error' }).catch(() => undefined);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async loop(): Promise<void> {
    for (;;) {
      if (this.cancelRequested || existsSync(this.store.cancelMarker(this.id))) return this.finish('cancelled');
      const messages = await this.takeInbox();
      if (messages.length === 0) {
        await this.log.flush();
        // Re-check under the status lock so a message that lands now still gets its turn.
        const idle = await this.store.updateStatus(this.id, async (s) => {
          if ((await this.store.readInbox(this.id)).length > 0) return false;
          this.markFinished(s, 'completed');
          return true;
        });
        if (idle) return;
        continue;
      }

      const turn = await this.runTurn(messages.join('\n\n'));
      if (turn.outcome === 'ok') {
        await this.store.updateStatus(this.id, (s) => void (s.result = turn.result));
        continue;
      }
      if (turn.outcome === 'interrupted') continue;

      const dropped = (await this.store.readInbox(this.id)).length;
      if (dropped) this.log.marker('messages_dropped', { count: dropped });
      if (turn.outcome === 'cancelled') return this.finish('cancelled');
      if (turn.outcome === 'timed_out') return this.finish('timed_out', { error: `exceeded max_minutes (${this.meta.maxMinutes})` });
      return this.finish('failed', { error: turn.error, stopReason: turn.stopReason, usageLimit: turn.usageLimit });
    }
  }

  private async takeInbox(): Promise<string[]> {
    const items = await this.store.readInbox(this.id);
    await this.store.removeInbox(this.id, items.map((i) => i.name));
    return items.map((i) => i.message.text);
  }

  private markFinished(s: { state: TaskState; finishedAt?: string; eventCount: number; runnerPid?: number; claudePid?: number }, state: TaskState): void {
    s.state = state;
    s.finishedAt = new Date().toISOString();
    s.eventCount = this.log.count;
    delete s.runnerPid;
    delete s.claudePid;
  }

  private async finish(state: TaskState, extra: { error?: string; stopReason?: string; usageLimit?: UsageLimit } = {}): Promise<void> {
    await this.log.flush();
    await this.store.updateStatus(this.id, async (s) => {
      this.markFinished(s, state);
      if (extra.error) s.error = redact(extra.error);
      if (extra.stopReason) s.stopReason = extra.stopReason;
      if (extra.usageLimit) s.usageLimit = extra.usageLimit;
      await this.store.removeInbox(this.id, (await this.store.readInbox(this.id)).map((m) => m.name));
    });
  }

  private async cloneIfNeeded(): Promise<{ error?: string; timedOut: boolean } | undefined> {
    if (this.meta.workspace !== 'repo_url' || existsSync(`${this.meta.cwd}/.git`)) return undefined;
    this.log.marker('clone_start', { repo_url: this.meta.repoUrl });
    const proc = spawn(
      'git',
      ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', 'clone', '--depth', '1', '--', this.meta.repoUrl ?? '', this.meta.cwd],
      { detached: true, stdio: 'ignore', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    );
    let error: string | undefined;
    proc.once('error', (err) => { error = safeError(err); });
    const { exitCode, timedOut } = await this.watchChild(proc, 'clone').closed;
    if (exitCode === 0 && !timedOut) return undefined;
    return { timedOut, error: `git clone failed: ${error ?? proc.signalCode ?? `exit code ${exitCode}`}` };
  }

  private watchChild(proc: ChildProcess, kind: 'turn' | 'clone') {
    const started = Date.now();
    let timedOut = false;
    let interrupted = false;
    let escalation: NodeJS.Timeout | undefined;
    let exited = false;
    const terminate = () => {
      if (exited || escalation) return;
      killGroup(proc.pid, 'SIGTERM');
      escalation = setTimeout(() => killGroup(proc.pid, 'SIGKILL'), this.killGraceMs).unref();
    };
    this.terminate = terminate;
    const watcher = setInterval(() => {
      void (async () => {
        if (exited || this.cancelRequested || escalation) return;
        if (existsSync(this.store.cancelMarker(this.id))) {
          this.cancelRequested = true;
          return terminate();
        }
        if (Date.now() - this.runStart > this.meta.maxMinutes * 60_000) {
          timedOut = true;
          return terminate();
        }
        if (kind === 'clone') {
          if (Date.now() - started >= 180_000) terminate();
          return;
        }
        if ((await this.store.readInbox(this.id)).some((i) => i.message.interrupt) && !exited) {
          interrupted = true;
          terminate();
        }
      })().catch(() => undefined);
    }, this.pollMs);
    if (this.cancelRequested) terminate();

    const cleanup = () => {
      exited = true;
      clearInterval(watcher);
      clearTimeout(escalation);
      this.terminate = undefined;
    };
    proc.once('exit', () => {
      cleanup();
      // Descendants may hold the pipes open. Stop the group before waiting for close.
      if (proc.pid) {
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch {
          // The group is already gone. Its leader's pid is no longer ours to signal.
        }
      }
    });
    const closed = new Promise<{ exitCode: number | null; timedOut: boolean; interrupted: boolean }>((resolve) => {
      proc.once('close', (exitCode) => {
        if (!exited) cleanup(); // A failed spawn emits close without exit.
        resolve({ exitCode, timedOut, interrupted });
      });
    });
    return { closed, terminate };
  }

  private async runTurn(prompt: string): Promise<TurnResult> {
    const { meta, log } = this;
    const status = (await this.store.getStatus(this.id))!;
    if (meta.maxBudgetUsd !== undefined && status.costUsd >= meta.maxBudgetUsd) {
      return { outcome: 'failed', error: 'budget exhausted for this task', stopReason: 'budget_exhausted' };
    }
    log.marker('turn_start', { turn: status.turns + 1, message: prompt.length > 4000 ? `${prompt.slice(0, 4000)}…` : prompt });

    let lastResult: ResultEvent | undefined;
    let lastText = '';
    let apiErrorText = '';
    let refusal: StructuredLimit | undefined;
    let sessionWrite: Promise<void> | undefined;
    let spawnError: string | undefined;
    let stderrTail = '';
    let stderrBytes = 0;
    const proc = spawn(this.opts.claudeBin, buildClaudeArgs(meta, status), {
      cwd: meta.cwd,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    proc.on('error', (err) => {
      spawnError =
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? `claude binary "${this.opts.claudeBin}" not found (is Claude Code installed on the server?)`
          : safeError(err);
    });
    proc.stdin?.on('error', () => undefined);

    const stderrLog = createWriteStream(this.store.logPath(this.id, 'stderr.log'), { flags: 'a', mode: 0o600 });
    const stderrDone = finished(stderrLog).catch(() => log.marker('stderr_log_failed'));
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderrTail = (stderrTail + text).slice(-4000);
      if (!stderrLog.destroyed && stderrBytes < MAX_STDERR_LOG_BYTES) {
        stderrBytes += chunk.length;
        stderrLog.write(redact(text));
      }
    });

    const stdoutDone = new Promise<void>((resolve) => {
      const lines = createInterface({ input: proc.stdout });
      lines.on('line', (line) => {
        if (!line.trim()) return;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line) as Record<string, unknown>;
          if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('not a stream event');
        } catch {
          log.append({ type: 'raw', text: redact(line.slice(0, 2000)) });
          return;
        }
        if (!sessionWrite && typeof event.session_id === 'string') {
          sessionWrite = this.store.updateStatus(this.id, (s) => void (s.sessionEstablished = true)).catch(() => undefined);
        }
        if (event.type === 'assistant') {
          lastText = assistantText(event) || lastText;
          if (event.is_api_error_message === true || event.error === 'rate_limit') apiErrorText = assistantText(event) || apiErrorText;
        }
        const seen = structuredLimit(event);
        if (seen) refusal = { ...refusal, ...seen };
        if (event.type === 'result') lastResult = event as ResultEvent;
        log.append(event, line.length);
      });
      lines.on('close', resolve);
    });

    const { closed, terminate } = this.watchChild(proc, 'turn');
    if (proc.pid) {
      try {
        await this.store.updateStatus(this.id, (s) => void (s.claudePid = proc.pid));
        proc.stdin.end(prompt);
      } catch (err) {
        spawnError = safeError(err);
        terminate();
      }
    }
    const { exitCode, timedOut, interrupted } = await closed;
    await stdoutDone;
    stderrLog.end();
    await Promise.all([sessionWrite, stderrDone]);

    await this.store.updateStatus(this.id, (s) => {
      delete s.claudePid;
      s.turns += 1;
      s.costUsd += lastResult?.total_cost_usd ?? 0;
      s.sessionEstablished ||= !!sessionWrite;
      s.eventCount = log.count;
    });

    const outcome = this.cancelRequested
      ? 'cancelled'
      : timedOut
        ? 'timed_out'
        : interrupted
          ? 'interrupted'
          : lastResult && !lastResult.is_error && exitCode === 0
            ? 'ok'
            : 'failed';
    log.marker('turn_end', { outcome, exit_code: exitCode });

    if (outcome === 'ok') return { outcome, result: lastResult?.result || lastText };
    if (outcome !== 'failed') return { outcome };
    const reason =
      spawnError || lastResult?.result || (stderrTail.trim() ? stderrTail.trim().split('\n').slice(-3).join(' | ') : `claude exited with code ${exitCode}`);
    const limit = spawnError ? undefined : detectUsageLimit({ structured: refusal, texts: [reason, apiErrorText] });
    if (limit) return { outcome, error: safeError(limit.message).slice(0, 2000), stopReason: 'usage_limit', usageLimit: limit.limit };
    return {
      outcome,
      error: safeError(reason).slice(0, 2000),
      stopReason: lastResult?.subtype === 'success' ? lastResult.terminal_reason : lastResult?.subtype,
    };
  }
}

export async function runTask(opts: RunnerOptions): Promise<void> {
  await (await TaskRunner.open(opts)).run();
}
