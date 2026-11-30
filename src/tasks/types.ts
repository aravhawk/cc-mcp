import type { Effort } from '../config.js';

export type TaskState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out';

export const isTerminal = (state: TaskState): boolean => state !== 'queued' && state !== 'running';

export type WorkspaceKind = 'research' | 'path' | 'worktree' | 'repo_url';

/** Fixed at creation, except name and tags (update_task). */
export interface TaskMeta {
  id: string;
  owner: string;
  name?: string;
  tags: string[];
  prompt: string;
  workspace: WorkspaceKind;
  cwd: string;
  repoUrl?: string;
  model: string;
  effort: Effort;
  allowedTools: string[];
  maxMinutes: number;
  maxBudgetUsd?: number;
  sessionId: string;
  createdAt: string;
}

/** What a subscription-limit failure says about when the session can continue. */
export interface UsageLimit {
  limit?: string;
  resetsAt?: string;
  timezone?: string;
}

/** Runtime state. The runner owns it while a task runs; the server writes it for queue transitions. */
export interface TaskStatus {
  state: TaskState;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt: string;
  heartbeatAt?: string;
  runnerPid?: number;
  claudePid?: number;
  sessionEstablished: boolean;
  turns: number;
  costUsd: number;
  eventCount: number;
  result?: string;
  error?: string;
  stopReason?: string;
  usageLimit?: UsageLimit;
}

export interface StoredEvent {
  seq: number;
  ts: string;
  event: Record<string, unknown>;
}

export interface InboxMessage {
  text: string;
  interrupt: boolean;
  from: string;
  ts: string;
}
