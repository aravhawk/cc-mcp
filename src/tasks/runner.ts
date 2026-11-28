import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { redact, safeError } from '../redact.js';
import { buildClaudeArgs } from './claude.js';
import { searchText } from './events.js';
import { TaskStore } from './store.js';
import type { InboxMessage, TaskMeta, TaskState } from './types.js';

const execFileAsync = promisify(execFile);
const MAX_EVENT_BYTES = 200_000;
const MAX_STDERR_LOG = 1_000_000;

export interface RunnerOptions {
  taskDir: string;
  claudeBin: string;
  heartbeatMs?: number;
  pollMs?: number;
  killGraceMs?: number;
}

type TurnOutcome = 'ok' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted';

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

function assistantText(ev: Record<string, unknown>): string {
  const message = ev.message as { content?: unknown } | undefined;
  if (!Array.isArray(message?.content)) return '';
  return message.content
    .filter((b): b is { type: string; text: string } => typeof b === 'object' && b !== null && (b as { type?: string }).type === 'text')
    .map((b) => b.text)
    .join('\n');
}

/**
 * The per-task supervisor. It runs detached from the server, owns the Claude Code child processes,
 * and communicates only through files in the task directory, so it survives server restarts.
 */
export async function runTask(opts: RunnerOptions): Promise<void> {
  const id = basename(opts.taskDir);
  const store = new TaskStore(dirname(dirname(opts.taskDir)));
  const meta = (await store.getMeta(id)) as TaskMeta | undefined;
  if (!meta) throw new Error(`task ${id} has no meta.json`);
  const heartbeatMs = opts.heartbeatMs ?? 5000;
  const pollMs = opts.pollMs ?? 500;
  const killGraceMs = opts.killGraceMs ?? 5000;
  const runStart = Date.now();

  let seq = await store.countEvents(id);
  let chain: Promise<void> = Promise.resolve();
  let cancelRequested = false;
  let child: ChildProcess | undefined;

  const emit = (event: Record<string, unknown>, rawBytes?: number): void => {
    const approx = rawBytes ?? JSON.stringify(event).length;
    const body =
      approx > MAX_EVENT_BYTES
        ? { type: event.type, truncated: true, bytes: approx, preview: JSON.stringify(event).slice(0, 2000) }
        : event;
    const stored = { seq: ++seq, ts: new Date().toISOString(), event: body };
    const text = searchText(event);
    chain = chain
      .then(() => store.appendEvent(id, stored))
      .then(() => (text ? store.appendSearchText(id, text) : undefined))
      .catch(() => undefined);
  };
  const marker = (subtype: string, extra: Record<string, unknown> = {}) => emit({ type: 'cc_mcp', subtype, ...extra });

  const onSignal = () => {
    cancelRequested = true;
    killGroup(child?.pid, 'SIGTERM');
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  await rm(store.cancelMarker(id), { force: true });
  await store.updateStatus(id, (s) => {
    s.state = 'running';
    s.runnerPid = process.pid;
    s.startedAt = new Date().toISOString();
    s.heartbeatAt = new Date().toISOString();
    delete s.finishedAt;
    delete s.error;
    delete s.stopReason;
    delete s.result;
  });

  const heartbeat = setInterval(() => {
    store
      .updateStatus(id, (s) => {
        s.heartbeatAt = new Date().toISOString();
        s.claudePid = child?.pid;
        s.eventCount = seq;
      })
      .catch(() => undefined);
  }, heartbeatMs);

  const finish = async (state: TaskState, extra: { error?: string; stopReason?: string; result?: string } = {}) => {
    clearInterval(heartbeat);
    await chain;
    await store.updateStatus(id, async (s) => {
      s.state = state;
      s.finishedAt = new Date().toISOString();
      s.eventCount = seq;
      delete s.runnerPid;
      delete s.claudePid;
      if (extra.error) s.error = redact(extra.error);
      if (extra.stopReason) s.stopReason = extra.stopReason;
      if (extra.result !== undefined) s.result = extra.result;
      await store.removeInbox(id, (await store.readInbox(id)).map((m) => m.name));
    });
  };

  const takeInbox = async (): Promise<InboxMessage[]> => {
    const items = await store.readInbox(id);
    await store.removeInbox(id, items.map((i) => i.name));
    return items.map((i) => i.message);
  };

  const hasInterrupt = async (): Promise<boolean> => (await store.readInbox(id)).some((i) => i.message.interrupt);

  const prepare = async (): Promise<string | undefined> => {
    if (meta.workspace !== 'repo_url' || existsSync(`${meta.cwd}/.git`)) return undefined;
    marker('clone_start', { repo_url: meta.source?.repo_url });
    try {
      await execFileAsync(
        'git',
        ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', 'clone', '--depth', '1', '--', meta.source?.repo_url ?? '', meta.cwd],
        { timeout: 180_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      );
      return undefined;
    } catch (err) {
      return `git clone failed: ${safeError(err).split('\n')[0]}`;
    }
  };

  const runTurn = async (prompt: string): Promise<{ outcome: TurnOutcome; error?: string; stopReason?: string; result?: string }> => {
    const status = (await store.getStatus(id))!;
    if (meta.maxBudgetUsd !== undefined && status.costUsd >= meta.maxBudgetUsd) {
      return { outcome: 'failed', error: 'budget exhausted for this task', stopReason: 'budget_exhausted' };
    }
    const args = buildClaudeArgs(meta, status);
    const started = Date.now();
    marker('turn_start', { turn: status.turns + 1, message: prompt.length > 4000 ? prompt.slice(0, 4000) + '…' : prompt });

    let lastResult: Record<string, unknown> | undefined;
    let lastText = '';
    let sawSession = false;
    let spawnError: string | undefined;
    let stderrTail = '';
    let timedOut = false;
    let interrupted = false;
    let stderrBytes = 0;
    const stderrLog = createWriteStream(store.logPath(id, 'stderr.log'), { flags: 'a', mode: 0o600 });

    const proc = spawn(opts.claudeBin, args, { cwd: meta.cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    child = proc;
    proc.on('error', (err) => {
      spawnError = (err as NodeJS.ErrnoException).code === 'ENOENT' ? `claude binary "${opts.claudeBin}" not found (is Claude Code installed on the server?)` : safeError(err);
    });
    proc.stdin?.on('error', () => undefined);
    proc.stdin?.end(prompt);

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
      if (stderrBytes < MAX_STDERR_LOG) {
        stderrBytes += chunk.length;
        stderrLog.write(redact(chunk.toString('utf8')));
      }
    });

    const linesDone = new Promise<void>((resolve) => {
      if (!proc.stdout) return resolve();
      const rl = createInterface({ input: proc.stdout });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(line) as Record<string, unknown>;
        } catch {
          emit({ type: 'raw', text: redact(line.slice(0, 2000)) });
          return;
        }
        if (!sawSession && typeof ev.session_id === 'string') {
          sawSession = true;
          store.updateStatus(id, (s) => void (s.sessionEstablished = true)).catch(() => undefined);
        }
        if (ev.type === 'assistant') lastText = assistantText(ev) || lastText;
        if (ev.type === 'result') lastResult = ev;
        emit(ev, line.length);
      });
      rl.on('close', resolve);
    });

    const terminate = () => {
      killGroup(proc.pid, 'SIGTERM');
      setTimeout(() => killGroup(proc.pid, 'SIGKILL'), killGraceMs).unref();
    };
    const watcher = setInterval(() => {
      void (async () => {
        if (cancelRequested) return;
        if (existsSync(store.cancelMarker(id))) {
          cancelRequested = true;
          return terminate();
        }
        if (!timedOut && Date.now() - runStart > meta.maxMinutes * 60_000) {
          timedOut = true;
          return terminate();
        }
        if (!interrupted && (await hasInterrupt())) {
          interrupted = true;
          terminate();
        }
      })().catch(() => undefined);
    }, pollMs);
    if (cancelRequested) terminate();

    const exitCode = await new Promise<number | null>((resolve) => {
      proc.on('close', (code) => resolve(code));
      proc.on('error', () => resolve(null));
    });
    clearInterval(watcher);
    await linesDone;
    stderrLog.end();
    killGroup(proc.pid, 'SIGKILL');
    child = undefined;

    const result = lastResult as { result?: string; is_error?: boolean; subtype?: string; total_cost_usd?: number; num_turns?: number } | undefined;
    await store.updateStatus(id, (s) => {
      s.turns += 1;
      s.activeMs += Date.now() - started;
      s.costUsd += typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : 0;
      s.claudeTurns += typeof result?.num_turns === 'number' ? result.num_turns : 0;
      if (sawSession) s.sessionEstablished = true;
      s.eventCount = seq;
    });

    let outcome: TurnOutcome;
    if (cancelRequested) outcome = 'cancelled';
    else if (timedOut) outcome = 'timed_out';
    else if (interrupted) outcome = 'interrupted';
    else if (result && !result.is_error && exitCode === 0) outcome = 'ok';
    else outcome = 'failed';
    marker('turn_end', { outcome, exit_code: exitCode });

    if (outcome === 'ok') return { outcome, result: (typeof result?.result === 'string' && result.result) || lastText };
    if (outcome !== 'failed') return { outcome };
    const reason =
      spawnError ||
      (typeof result?.result === 'string' && result.result) ||
      (stderrTail.trim() ? stderrTail.trim().split('\n').slice(-3).join(' | ') : `claude exited with code ${exitCode}`);
    const terminal = (lastResult as { terminal_reason?: string } | undefined)?.terminal_reason;
    return { outcome, error: safeError(reason).slice(0, 2000), stopReason: result?.subtype === 'success' ? terminal : result?.subtype };
  };

  try {
    const prepError = await prepare();
    if (prepError) return await finish('failed', { error: prepError, stopReason: 'prepare_failed' });

    for (;;) {
      const batch = await takeInbox();
      if (batch.length === 0) {
        const done = await store.updateStatus(id, async (s) => {
          if ((await store.readInbox(id)).length > 0) return false;
          s.state = 'completed';
          s.finishedAt = new Date().toISOString();
          s.eventCount = seq;
          delete s.runnerPid;
          delete s.claudePid;
          return true;
        });
        if (done) break;
        continue;
      }
      const turn = await runTurn(batch.map((m) => m.text).join('\n\n'));
      if (turn.outcome === 'ok') {
        await store.updateStatus(id, (s) => void (s.result = turn.result));
        continue;
      }
      if (turn.outcome === 'interrupted') continue;
      const dropped = (await store.readInbox(id)).length;
      if (dropped) marker('messages_dropped', { count: dropped });
      await finish(
        turn.outcome === 'cancelled' ? 'cancelled' : turn.outcome === 'timed_out' ? 'timed_out' : 'failed',
        {
          error:
            turn.outcome === 'timed_out' ? `exceeded max_minutes (${meta.maxMinutes})` : turn.outcome === 'cancelled' ? undefined : turn.error,
          stopReason: turn.stopReason,
        },
      );
      break;
    }
  } catch (err) {
    await finish('failed', { error: `runner error: ${safeError(err)}`, stopReason: 'runner_error' }).catch(() => undefined);
  } finally {
    clearInterval(heartbeat);
    await chain;
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  }
}
