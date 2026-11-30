import { truncate } from '../util/text.js';
import type { TaskMeta, TaskStatus } from './types.js';

export type View = Record<string, unknown>;

/** What clients see of a task. brief is the list/search row; the full view adds paths, result and error. */
export function taskView(meta: TaskMeta, status: TaskStatus, opts: { resultMaxChars?: number; brief?: boolean } = {}): View {
  const brief: View = {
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
  if (opts.brief) return brief;
  return {
    ...brief,
    cwd: meta.cwd,
    session_id: meta.sessionId,
    event_count: status.eventCount,
    max_minutes: meta.maxMinutes,
    ...(meta.maxBudgetUsd !== undefined ? { max_budget_usd: meta.maxBudgetUsd } : {}),
    ...(status.result !== undefined ? { result: truncate(status.result, opts.resultMaxChars ?? 50_000), result_chars: status.result.length } : {}),
    ...(status.error ? { error: status.error } : {}),
    ...(status.stopReason ? { stop_reason: status.stopReason } : {}),
    ...(status.usageLimit ? { usage_limit: { limit: status.usageLimit.limit, resets_at: status.usageLimit.resetsAt, timezone: status.usageLimit.timezone } } : {}),
  };
}
