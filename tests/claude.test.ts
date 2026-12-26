import { expect, it } from 'vitest';
import { buildClaudeArgs } from '../src/tasks/claude.js';
import type { TaskMeta } from '../src/tasks/types.js';

it.each([
  { maxBudgetUsd: 0.001, costUsd: 0 },
  { maxBudgetUsd: 1, costUsd: 0.875 },
])('passes the remaining $maxBudgetUsd minus $costUsd without rounding to cents', ({ maxBudgetUsd, costUsd }) => {
  const meta: TaskMeta = {
    id: 'task', owner: 'test', tags: [], prompt: 'test', workspace: 'research', cwd: '/tmp',
    model: 'opus', effort: 'high', allowedTools: [], maxMinutes: 5, maxBudgetUsd, sessionId: 'session', createdAt: '',
  };
  const args = buildClaudeArgs(meta, { sessionEstablished: costUsd > 0, costUsd });
  expect(Number(args[args.indexOf('--max-budget-usd') + 1])).toBe(maxBudgetUsd - costUsd);
});
