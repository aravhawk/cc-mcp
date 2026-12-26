import type { TaskMeta, TaskStatus } from './types.js';

const RESEARCH_SYSTEM_PROMPT = [
  'You are running as an unattended research and analysis task. No human can answer questions while you work.',
  'Do not ask for clarification: make reasonable assumptions and state them.',
  'Your final message is returned to the requester verbatim, so make it a complete, self-contained report',
  'with the key findings first, then supporting detail and sources. Save any large artifacts as files in the',
  'working directory and mention their names instead of pasting them.',
].join(' ');

/**
 * argv for one Claude Code turn. The prompt goes on stdin: --allowedTools is variadic and would swallow a
 * positional prompt, and argv is visible in ps.
 */
export function buildClaudeArgs(meta: TaskMeta, status: Pick<TaskStatus, 'sessionEstablished' | 'costUsd'>): string[] {
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  args.push(status.sessionEstablished ? '--resume' : '--session-id', meta.sessionId);
  args.push('--model', meta.model, '--effort', meta.effort, '--permission-mode', 'acceptEdits');
  // --tools removes every other tool outright; --allowedTools only pre-approves the ones that remain.
  args.push('--tools', [...new Set(meta.allowedTools.map((t) => t.replace(/\(.*$/, '')))].join(','));
  if (meta.allowedTools.length > 0) args.push('--allowedTools', meta.allowedTools.join(','));
  args.push('--strict-mcp-config');
  if (meta.maxBudgetUsd !== undefined) {
    const remaining = meta.maxBudgetUsd - status.costUsd;
    // Keep the usual two decimals only when that preserves the remaining cap.
    const cents = Math.round(remaining * 100);
    args.push('--max-budget-usd', cents / 100 === remaining ? remaining.toFixed(2) : String(remaining));
  }
  if (meta.workspace === 'research') args.push('--append-system-prompt', RESEARCH_SYSTEM_PROMPT);
  return args;
}
