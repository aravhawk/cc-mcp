import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Principal } from '../auth/store.js';
import { defaultEffort, EFFORTS, type Config } from '../config.js';
import { UserError } from '../errors.js';
import type { Logger } from '../log.js';
import { safeError } from '../redact.js';
import type { TaskManager } from '../tasks/manager.js';
import { version } from '../version.js';

export interface ToolContext {
  config: Config;
  manager: TaskManager;
  log: Logger;
  principal: Principal;
  signal: AbortSignal;
}

const text = (body: string, isError?: boolean): CallToolResult => ({ content: [{ type: 'text', text: body }], isError });

/** One server per request (the transport is stateless), bound to the authenticated principal. */
export function createMcpServer(ctx: ToolContext): McpServer {
  const { config, manager, principal } = ctx;
  const server = new McpServer({ name: 'cc-mcp', version });

  function tool<S extends z.ZodRawShape>(
    name: string,
    meta: { title: string; description: string; inputSchema: S; readOnly?: boolean },
    run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  ): void {
    server.registerTool(
      name,
      { title: meta.title, description: meta.description, inputSchema: meta.inputSchema as z.ZodRawShape, annotations: { readOnlyHint: meta.readOnly ?? false } },
      async (args: Record<string, unknown>) => {
        try {
          return text(JSON.stringify(await run(args as z.infer<z.ZodObject<S>>)));
        } catch (err) {
          if (err instanceof UserError) return text(safeError(err), true);
          ctx.log.error('tool failed', { tool: name, error: safeError(err) });
          return text('internal error; see the server log', true);
        }
      },
    );
  }

  const taskId = z.string().min(3).max(64).describe('Task id returned by start_task.');
  const resultMaxChars = z.number().int().min(100).max(500_000).optional().describe('Truncate the result to this many characters (default 50000).');
  const efforts = EFFORTS.slice(0, EFFORTS.indexOf(config.maxEffort) + 1) as [string, ...string[]];
  const runFields = {
    prompt: z.string().min(1).max(200_000).describe('What Claude Code should do. State the deliverable; the final message becomes the task result.'),
    name: z.string().max(80).optional().describe('Human-readable name, searchable and changeable with update_task.'),
    tags: z.array(z.string().max(32)).max(10).optional().describe('Tags for filtering and search (letters, digits, . _ : -).'),
    model: z.string().max(64).optional().describe(`Model alias or full name. Default ${config.defaultModel}; allowed: ${config.allowedModels.join(', ')}.`),
    effort: z.enum(efforts).optional().describe(`Reasoning effort. Default ${defaultEffort(config)}; this server allows up to ${config.maxEffort}.`),
    max_minutes: z.number().int().min(1).max(config.maxMinutes).optional().describe(`Wall-clock limit per run. Default ${config.defaultMinutes}, max ${config.maxMinutes}.`),
    max_budget_usd: z.number().positive().optional().describe('Spend cap in USD (API-equivalent) for the whole task.'),
  };
  const waitSeconds = z.number().min(0).max(config.maxWaitSeconds).optional();

  tool(
    'start_task',
    {
      title: 'Start a Claude Code task',
      description:
        'Start an asynchronous Claude Code task and return its id at once. Without path or repo_url it is a research run in a fresh scratch directory ' +
        '(web search and file tools, no shell). Follow it with wait_task or get_task. Tasks beyond the concurrency limit queue.',
      inputSchema: {
        ...runFields,
        path: z.string().optional().describe("Absolute path of an existing directory to work in. Allowed only inside the operator's allowed roots."),
        isolation: z.enum(['in_place', 'worktree']).optional().describe('With path: edit in place (default) or work in a throwaway git worktree.'),
        repo_url: z.string().optional().describe('https URL of a repository to clone and work in. Off unless the operator enabled it.'),
      },
    },
    (args) => manager.create(principal, args),
  );

  tool(
    'get_task',
    {
      title: 'Get task status and result',
      description: 'State (queued, running, completed, failed, cancelled, timed_out), cost and, once finished, the final result text. Does not block.',
      inputSchema: { task_id: taskId, result_max_chars: resultMaxChars },
      readOnly: true,
    },
    (a) => manager.get(principal, a.task_id, a.result_max_chars),
  );

  tool(
    'wait_task',
    {
      title: 'Wait for a task to finish',
      description:
        `Block until the task finishes or timeout_seconds passes (server cap ${config.maxWaitSeconds}s, below typical tunnel timeouts). ` +
        'timed_out=true means it is still running: call again.',
      inputSchema: { task_id: taskId, timeout_seconds: waitSeconds.describe(`Default 60, max ${config.maxWaitSeconds}.`), result_max_chars: resultMaxChars },
      readOnly: true,
    },
    (a) => manager.wait(principal, a.task_id, a.timeout_seconds ?? 60, ctx.signal, a.result_max_chars),
  );

  tool(
    'get_events',
    {
      title: 'Page through a task transcript',
      description:
        'Read the transcript: assistant text, tool calls and results. Page with after=<next_after from the last call>, or use tail=true for the newest events. ' +
        'format "raw" returns the original Claude Code stream-json.',
      inputSchema: {
        task_id: taskId,
        after: z.number().int().min(0).optional().describe('Return events with seq greater than this (default 0, the start).'),
        limit: z.number().int().min(1).max(200).optional().describe('Default 30.'),
        tail: z.boolean().optional().describe('Newest events instead of paging from the start.'),
        format: z.enum(['compact', 'raw']).optional(),
        types: z.array(z.string()).max(10).optional().describe('Only these event types, e.g. ["assistant","result"].'),
        max_chars: z.number().int().min(100).max(50_000).optional().describe('Truncate each text field (default 2000).'),
      },
      readOnly: true,
    },
    (a) => manager.events(principal, a.task_id, { after: a.after, limit: a.limit, tail: a.tail, format: a.format, types: a.types, maxChars: a.max_chars }),
  );

  tool(
    'send_message',
    {
      title: 'Send a follow-up message to a task',
      description:
        'auto (default): a running task receives the message after its current turn, a finished task resumes in the same Claude Code session. ' +
        'join: running tasks only. interrupt: stop the current turn now and continue with this message. resume: finished tasks only.',
      inputSchema: { task_id: taskId, message: z.string().min(1).max(200_000), mode: z.enum(['auto', 'join', 'interrupt', 'resume']).optional() },
    },
    (a) => manager.sendMessage(principal, a.task_id, a.message, a.mode),
  );

  tool(
    'cancel_task',
    {
      title: 'Cancel a task',
      description: 'Stop a queued or running task. Its session is kept, so send_message can resume it later.',
      inputSchema: { task_id: taskId },
    },
    (a) => manager.cancel(principal, a.task_id),
  );

  tool(
    'list_tasks',
    {
      title: 'List tasks',
      description: 'Your tasks, newest first, optionally filtered by state or tag.',
      inputSchema: {
        state: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'timed_out']).optional(),
        tag: z.string().max(32).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      readOnly: true,
    },
    (a) => manager.list(principal, a),
  );

  tool(
    'search_tasks',
    {
      title: 'Search task history',
      description: 'Full-text search over names, tags, prompts, results and transcripts. Every term must match; "double quotes" keep a phrase together.',
      inputSchema: { query: z.string().min(1).max(300), tag: z.string().max(32).optional(), limit: z.number().int().min(1).max(50).optional() },
      readOnly: true,
    },
    (a) => manager.search(principal, a.query, a),
  );

  tool(
    'update_task',
    {
      title: 'Rename or retag a task',
      description: 'Change name and tags without touching the run. name "" clears the name; tags replaces all tags.',
      inputSchema: {
        task_id: taskId,
        name: z.string().max(80).optional(),
        tags: z.array(z.string().max(32)).max(10).optional(),
        add_tags: z.array(z.string().max(32)).max(10).optional(),
        remove_tags: z.array(z.string().max(32)).max(10).optional(),
      },
    },
    (a) => manager.update(principal, a.task_id, a),
  );

  tool(
    'ask',
    {
      title: 'Ask Claude Code and wait for the answer',
      description: 'Start a research task and block until it finishes or timeout_seconds passes. If it times out the task keeps running: continue with wait_task.',
      inputSchema: { ...runFields, timeout_seconds: waitSeconds.describe(`Default 60, max ${config.maxWaitSeconds}.`) },
    },
    async ({ timeout_seconds, ...run }) => {
      const started = await manager.create(principal, run);
      const done = await manager.wait(principal, started.id as string, timeout_seconds ?? 60, ctx.signal);
      return done.timed_out ? { ...done, hint: 'Still running: call wait_task with this id.' } : done;
    },
  );

  return server;
}
