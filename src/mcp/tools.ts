import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { EFFORTS, type Config } from '../config.js';
import { UserError } from '../errors.js';
import type { Logger } from '../log.js';
import { safeError } from '../redact.js';
import type { TaskManager } from '../tasks/manager.js';
import type { Principal } from '../tasks/types.js';

export interface ToolContext {
  config: Config;
  manager: TaskManager;
  log: Logger;
  principal: Principal;
  signal: AbortSignal;
}

const SERVER_VERSION = '0.1.0';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const ok = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const fail = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

export function createMcpServer(ctx: ToolContext): McpServer {
  const { config, manager, principal } = ctx;
  const server = new McpServer({ name: 'cc-mcp', version: SERVER_VERSION });

  const efforts = EFFORTS.slice(0, EFFORTS.indexOf(config.maxEffort) + 1) as unknown as [string, ...string[]];
  const guard =
    <A>(tool: string, fn: (args: A) => Promise<unknown>) =>
    async (args: A): Promise<ToolResult> => {
      try {
        return ok(await fn(args));
      } catch (err) {
        if (err instanceof UserError) return fail(safeError(err));
        ctx.log.error('tool failed', { tool, error: safeError(err) });
        return fail('internal error; see the server log');
      }
    };

  const taskId = z.string().min(3).max(64).describe('Task id returned by start_task.');
  const startFields = {
    prompt: z.string().min(1).max(200_000).describe('What Claude Code should do. Be specific about the deliverable; the final message is returned as the task result.'),
    name: z.string().max(80).optional().describe('Optional human-readable name for the task (searchable, changeable with update_task).'),
    tags: z.array(z.string().max(32)).max(10).optional().describe('Optional tags for filtering and search (letters, digits, . _ : -).'),
    model: z.string().max(64).optional().describe(`Model alias or full name. Default: ${config.defaultModel}. Allowed: ${config.allowedModels.join(', ')}.`),
    effort: z.enum(efforts).optional().describe(`Reasoning effort. Default: ${config.defaultEffort}; this server's ceiling is ${config.maxEffort}.`),
    max_minutes: z.number().int().min(1).max(config.maxMinutesCeiling).optional().describe(`Wall-clock limit for the run in minutes. Default ${config.defaultMaxMinutes}, max ${config.maxMinutesCeiling}.`),
    max_budget_usd: z.number().positive().optional().describe('Optional spend cap in USD (API-equivalent cost) for the whole task.'),
  };

  server.registerTool(
    'start_task',
    {
      title: 'Start a Claude Code task',
      description:
        'Start an asynchronous Claude Code task and return immediately with its id and state. ' +
        'Without path/repo_url the task is a research/analysis run in a fresh managed scratch directory (web search and file tools; no shell). ' +
        'Poll with get_task, block with wait_task, or page the transcript with get_events. Tasks beyond the concurrency limit are queued.',
      inputSchema: {
        ...startFields,
        path: z.string().optional().describe('Absolute path of an existing directory to work in. Only works inside the server operator\'s allowed roots.'),
        isolation: z.enum(['in_place', 'worktree']).optional().describe('With path: in_place (default) edits the directory directly; worktree runs in a throwaway git worktree.'),
        repo_url: z.string().optional().describe('https URL of a repository to clone and work in. Disabled unless the operator enabled it.'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    guard('start_task', (args) => manager.start(principal, args)),
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get task status and result',
      description:
        'Return a task\'s state (queued, running, completed, failed, cancelled, timed_out), metadata, cost and, once finished, its final result text. Non-blocking.',
      inputSchema: {
        task_id: taskId,
        result_max_chars: z.number().int().min(100).max(500_000).optional().describe('Truncate the result to this many characters (default 50000).'),
      },
      annotations: { readOnlyHint: true },
    },
    guard('get_task', (a: { task_id: string; result_max_chars?: number }) => manager.get(principal, a.task_id, a.result_max_chars)),
  );

  server.registerTool(
    'wait_task',
    {
      title: 'Wait for a task to finish',
      description:
        `Block until the task reaches a final state or timeout_seconds elapses (server cap: ${config.maxWaitSeconds}s, because tunnels and proxies drop idle requests). ` +
        'If it returns timed_out=true the task is still running: call wait_task again.',
      inputSchema: {
        task_id: taskId,
        timeout_seconds: z.number().min(0).max(config.maxWaitSeconds).optional().describe(`Seconds to wait (default 60, max ${config.maxWaitSeconds}).`),
        result_max_chars: z.number().int().min(100).max(500_000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    guard('wait_task', (a: { task_id: string; timeout_seconds?: number; result_max_chars?: number }) =>
      manager.wait(principal, a.task_id, a.timeout_seconds ?? 60, ctx.signal, a.result_max_chars),
    ),
  );

  server.registerTool(
    'get_events',
    {
      title: 'Page through a task transcript',
      description:
        'Read the task\'s transcript (assistant text, tool calls, tool results). Use after=<next_after from the previous call> to page forward, or tail=true for the most recent events. ' +
        'Default format is compact; raw returns the original Claude Code stream-json events.',
      inputSchema: {
        task_id: taskId,
        after: z.number().int().min(0).optional().describe('Return events with seq greater than this (default 0 = from the start).'),
        limit: z.number().int().min(1).max(200).optional().describe('Max events (default 30).'),
        tail: z.boolean().optional().describe('Return the newest events instead of paging from the start.'),
        format: z.enum(['compact', 'raw']).optional(),
        types: z.array(z.string()).max(10).optional().describe('Only these event types, e.g. ["assistant","result"].'),
        max_chars: z.number().int().min(100).max(50_000).optional().describe('Truncate each text field (default 2000).'),
      },
      annotations: { readOnlyHint: true },
    },
    guard('get_events', (a: { task_id: string; after?: number; limit?: number; tail?: boolean; format?: 'compact' | 'raw'; types?: string[]; max_chars?: number }) =>
      manager.events(principal, a.task_id, a),
    ),
  );

  server.registerTool(
    'send_message',
    {
      title: 'Send a follow-up message to a task',
      description:
        'Talk to an existing task. mode "auto" (default): if the task is running the message joins the conversation at the next turn boundary, otherwise it resumes the finished task in the same Claude Code session. ' +
        '"join": only for running tasks. "interrupt": stop the current turn now and continue with this message. "resume": only for finished tasks.',
      inputSchema: {
        task_id: taskId,
        message: z.string().min(1).max(200_000),
        mode: z.enum(['auto', 'join', 'interrupt', 'resume']).optional(),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    guard('send_message', (a: { task_id: string; message: string; mode?: 'auto' | 'join' | 'interrupt' | 'resume' }) =>
      manager.sendMessage(principal, a.task_id, a.message, a.mode),
    ),
  );

  server.registerTool(
    'cancel_task',
    {
      title: 'Cancel a task',
      description: 'Stop a queued or running task. The session transcript is kept and the task can be resumed later with send_message.',
      inputSchema: { task_id: taskId },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guard('cancel_task', (a: { task_id: string }) => manager.cancel(principal, a.task_id)),
  );

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description: 'List your tasks, newest first, optionally filtered by state or tag.',
      inputSchema: {
        state: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'timed_out']).optional(),
        tag: z.string().max(32).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    guard('list_tasks', (a: { state?: string; tag?: string; limit?: number; offset?: number }) => manager.list(principal, a)),
  );

  server.registerTool(
    'search_tasks',
    {
      title: 'Search task history',
      description:
        'Full-text search over task names, tags, prompts, results and transcripts. All terms must match; use "double quotes" for phrases. Returns scored tasks with snippets.',
      inputSchema: {
        query: z.string().min(1).max(300),
        tag: z.string().max(32).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    guard('search_tasks', (a: { query: string; tag?: string; limit?: number }) => manager.search(principal, a.query, a)),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Rename or retag a task',
      description: 'Change a task\'s name and/or tags without affecting its run. Pass name: "" to clear the name.',
      inputSchema: {
        task_id: taskId,
        name: z.string().max(80).optional(),
        tags: z.array(z.string().max(32)).max(10).optional().describe('Replace all tags.'),
        add_tags: z.array(z.string().max(32)).max(10).optional(),
        remove_tags: z.array(z.string().max(32)).max(10).optional(),
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    guard('update_task', (a: { task_id: string; name?: string; tags?: string[]; add_tags?: string[]; remove_tags?: string[] }) =>
      manager.update(principal, a.task_id, a),
    ),
  );

  server.registerTool(
    'ask',
    {
      title: 'Ask Claude Code a question and wait for the answer',
      description:
        'Start a research task and block until it finishes or timeout_seconds passes, returning the final text. ' +
        'If it times out the task keeps running in the background: continue with wait_task using the returned id.',
      inputSchema: {
        ...startFields,
        timeout_seconds: z.number().min(1).max(config.maxWaitSeconds).optional().describe(`Seconds to block (default 60, max ${config.maxWaitSeconds}).`),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    guard('ask', async (a: { prompt: string; timeout_seconds?: number } & Record<string, unknown>) => {
      const { timeout_seconds, ...startArgs } = a;
      const started = await manager.start(principal, startArgs as never);
      const done = await manager.wait(principal, started.id as string, timeout_seconds ?? 60, ctx.signal);
      return done.timed_out ? { ...done, hint: 'Still running. Call wait_task with this id to keep waiting.' } : done;
    }),
  );

  return server;
}
