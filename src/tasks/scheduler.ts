import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import { killGroup, processMatches } from '../util/process.js';
import { buildChildEnv } from './env.js';
import { dropPendingMessages } from './eventlog.js';
import type { TaskStore } from './store.js';
import { isTerminal, type TaskStatus } from './types.js';

const DEFAULT_STALE_MS = 30_000;

export interface SchedulerOptions {
  runnerEntry?: string;
  staleHeartbeatMs?: number;
}

/**
 * Starts runners for queued tasks (FIFO, up to max_concurrent) and fails tasks whose runner stopped
 * heart-beating. Runners are detached, so after a server restart it simply picks the live ones back up.
 */
export class Scheduler {
  private readonly active = new Map<string, symbol>();
  private readonly runnerEntry: string;
  private readonly staleMs: number;
  private timer?: NodeJS.Timeout;
  private ticking = false;

  constructor(
    private readonly config: Config,
    private readonly store: TaskStore,
    private readonly log: Logger,
    opts: SchedulerOptions = {},
  ) {
    this.runnerEntry = opts.runnerEntry ?? fileURLToPath(new URL('../runner-main.js', import.meta.url));
    this.staleMs = opts.staleHeartbeatMs ?? DEFAULT_STALE_MS;
  }

  async start(intervalMs = 1000): Promise<void> {
    for await (const { meta, status } of this.store.entries(Infinity)) {
      if (!isTerminal(status.state)) this.active.set(meta.id, Symbol());
    }
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Registers a queued task (new, or resumed by a message) and starts it as soon as there is a free slot. */
  enqueue(id: string): void {
    this.active.set(id, Symbol());
    void this.tick();
  }

  async queuedCount(): Promise<number> {
    let count = 0;
    for (const id of this.active.keys()) if ((await this.store.getStatus(id))?.state === 'queued') count += 1;
    return count;
  }

  /** 1-based position among queued tasks. */
  async queuePosition(id: string): Promise<number> {
    const mine = (await this.store.getStatus(id))?.queuedAt ?? '';
    let ahead = 0;
    for (const other of this.active.keys()) {
      const status = other === id ? undefined : await this.store.getStatus(other);
      if (status?.state === 'queued' && status.queuedAt < mine) ahead += 1;
    }
    return ahead + 1;
  }

  /** Marks a task cancelled when its runner could not do it. With onlyIfStale, a live runner is left alone. */
  async forceCancel(id: string, onlyIfStale = false): Promise<void> {
    const sessionId = (await this.store.getMeta(id))?.sessionId;
    await this.store.updateStatus(id, async (s) => {
      if (isTerminal(s.state)) return;
      if (onlyIfStale && !this.isStale(s)) return;
      this.kill(id, sessionId, s);
      await dropPendingMessages(this.store, id, s);
      s.state = 'cancelled';
      s.finishedAt = new Date().toISOString();
      delete s.runnerPid;
      delete s.claudePid;
    });
  }

  /** Kills the task's own processes only, never whatever has since been given their pids. */
  private kill(id: string, sessionId: string | undefined, s: TaskStatus): void {
    if (processMatches(s.claudePid, sessionId)) killGroup(s.claudePid, 'SIGKILL');
    if (processMatches(s.runnerPid, id)) killGroup(s.runnerPid, 'SIGKILL');
  }

  private isStale(status: { heartbeatAt?: string; updatedAt: string }): boolean {
    return Date.now() - Date.parse(status.heartbeatAt ?? status.updatedAt) > this.staleMs;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      let running = 0;
      const queued: Array<{ id: string; queuedAt: string }> = [];
      for (const [id, admission] of [...this.active]) {
        const status = await this.store.getStatus(id);
        // A resume can re-enqueue this id while we read the previous run's terminal status.
        if (this.active.get(id) !== admission) continue;
        if (!status || isTerminal(status.state)) this.active.delete(id);
        else if (status.state === 'queued') queued.push({ id, queuedAt: status.queuedAt });
        else if (!this.isStale(status) || !(await this.reap(id))) running += 1;
      }
      queued.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
      for (const { id } of queued.slice(0, Math.max(0, this.config.maxConcurrent - running))) await this.launch(id);
    } catch (err) {
      this.log.error('scheduler tick failed', { error: (err as Error).message });
    } finally {
      this.ticking = false;
    }
  }

  private async launch(id: string): Promise<void> {
    // Keep launch and failure cleanup in the same lock so neither can race a cancel and resume.
    await this.store.updateStatus(id, async (s) => {
      if (s.state !== 'queued') return;
      try {
        s.runnerPid = this.spawnRunner(id);
      } catch (err) {
        this.log.error('failed to launch task', { task: id, error: (err as Error).message });
        await dropPendingMessages(this.store, id, s);
        s.state = 'failed';
        s.error = 'could not launch runner';
        s.finishedAt = new Date().toISOString();
        return;
      }
      s.state = 'running';
      s.heartbeatAt = new Date().toISOString();
      s.startedAt ??= s.heartbeatAt;
    });
  }

  private spawnRunner(id: string): number {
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

  private async reap(id: string): Promise<boolean> {
    const sessionId = (await this.store.getMeta(id))?.sessionId;
    const reaped = await this.store.updateStatus(id, async (s) => {
      if (s.state !== 'running' || !this.isStale(s)) return false;
      this.kill(id, sessionId, s);
      await dropPendingMessages(this.store, id, s);
      s.state = 'failed';
      s.error = 'runner process disappeared (host restarted or process was killed); send a message to resume the session';
      s.stopReason = 'runner_lost';
      s.finishedAt = new Date().toISOString();
      delete s.runnerPid;
      delete s.claudePid;
      return true;
    });
    if (reaped) this.log.warn('reaped lost runner', { task: id });
    return reaped;
  }
}
