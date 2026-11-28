import type { Effort, PermissionMode } from '../config.js';

export type TaskState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out';

export const TERMINAL_STATES: readonly TaskState[] = ['completed', 'failed', 'cancelled', 'timed_out'];
export const isTerminal = (state: TaskState): boolean => TERMINAL_STATES.includes(state);

export type WorkspaceKind = 'research' | 'path' | 'worktree' | 'repo_url';

/** Immutable-ish description of a task. Name and tags can change via update_task. */
export interface TaskMeta {
  id: string;
  owner: string;
  name?: string;
  tags: string[];
  prompt: string;
  workspace: WorkspaceKind;
  cwd: string;
  source?: { path?: string; repo_url?: string };
  model: string;
  effort: Effort;
  permissionMode: PermissionMode;
  allowedTools: string[];
  strictMcp: boolean;
  maxMinutes: number;
  maxBudgetUsd?: number;
  sessionId: string;
  createdAt: string;
}

/** Mutable runtime state, owned by the runner process (and the server for queue transitions). */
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
  activeMs: number;
  costUsd: number;
  claudeTurns: number;
  eventCount: number;
  result?: string;
  error?: string;
  stopReason?: string;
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

export interface Principal {
  tokenId: string;
  label: string;
}
