import type { TaskMeta, TaskStatus } from './types.js';

export const RESEARCH_SYSTEM_PROMPT = [
  'You are running as an unattended research and analysis task. No human can answer questions while you work.',
  'Do not ask for clarification: make reasonable assumptions and state them.',
  'Your final message is returned to the requester verbatim, so make it a complete, self-contained report',
  'with the key findings first, then supporting detail and sources. Save any large artifacts as files in the',
  'working directory and mention their names instead of pasting them.',
].join(' ');

/** Builds the argv for one Claude Code turn. The prompt is delivered on stdin, never in argv. */
export function buildClaudeArgs(meta: TaskMeta, status: Pick<TaskStatus, 'sessionEstablished' | 'costUsd'>): string[] {
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  args.push(status.sessionEstablished ? '--resume' : '--session-id', meta.sessionId);
  args.push('--model', meta.model, '--effort', meta.effort, '--permission-mode', meta.permissionMode);
  const toolNames = [...new Set(meta.allowedTools.map((t) => t.replace(/\(.*$/, '')))];
  args.push('--tools', toolNames.join(','));
  if (meta.allowedTools.length > 0) args.push('--allowedTools', meta.allowedTools.join(','));
  if (meta.strictMcp) args.push('--strict-mcp-config');
  if (meta.maxBudgetUsd !== undefined) {
    const remaining = Math.max(0.01, meta.maxBudgetUsd - status.costUsd);
    args.push('--max-budget-usd', remaining.toFixed(2));
  }
  if (meta.workspace === 'research') args.push('--append-system-prompt', RESEARCH_SYSTEM_PROMPT);
  return args;
}
