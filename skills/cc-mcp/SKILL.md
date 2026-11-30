---
name: cc-mcp
description: Delegate research and coding work to a cc-mcp server, which runs Claude Code asynchronously on the user's own machine. Load when a cc-mcp MCP server is connected (tools such as start_task, wait_task, ask, send_message) or the user asks to hand work to "cc-mcp", "my Pi", or "Claude Code on my machine", including checking, resuming, cancelling, or searching earlier cc-mcp tasks.
---

# Delegating to cc-mcp

cc-mcp exposes Claude Code as an async task runner over MCP. Each task is a detached `claude -p` process on the operator's hardware, billed to the operator's Claude subscription. You start a task, leave, and come back for the result. Tasks survive server restarts and dropped connections.

Your client may prefix tool names (for example `mcp__cc-mcp__start_task`). Every tool returns one JSON text block; errors set `isError` with a short message.

## Pick the mode

| Need | Use |
| --- | --- |
| Short factual answer, likely under ~60-90 s | `ask` |
| Research, analysis, writing, anything longer | `start_task` with no `path` (research mode) |
| Read or edit code that lives on the server | `start_task` with `path` (and usually `isolation: "worktree"`) |
| Work on a public repo the server can clone | `start_task` with `repo_url` |

Research mode runs in a fresh scratch directory with `WebSearch`, `WebFetch`, `Read`, `Write`, `Edit`, `Glob`, `Grep` and **no shell**. Path and repo tasks get `Read`, `Glob`, `Grep`, `Edit`, `Write` by default: no shell, no web, so they cannot run tests, build, install, or commit unless the operator widened `CC_MCP_REPO_TOOLS`. No task has MCP servers. `path` is refused unless the operator set `CC_MCP_ALLOWED_ROOTS`; `repo_url` is refused unless they set `CC_MCP_REPO_URL_HOSTS`. Do not retry a refused mode; switch to research mode or tell the user which variable the operator must set.

## The async loop

1. `start_task` returns at once with `id` and `state` (`queued` or `running`).
2. `wait_task` blocks up to `timeout_seconds` (default 60, server cap `CC_MCP_MAX_WAIT_SECONDS`, default 90). `timed_out: true` means still active: call it again. Never loop on `get_task`; it does not block.
3. While waiting, `get_events` with `tail: true` shows what the task is doing, if you need to report progress or check it is on track.
4. A finished task's view carries `result` (its final message). Check `state`: only `completed` means success.
5. Follow up in the same Claude Code session with `send_message`; context carries over.

```
start_task({ prompt: "...", name: "pg-pooling-survey", tags: ["research"], model: "opus", effort: "high", max_minutes: 45 })
→ { id: "t_...", state: "queued", ... }
wait_task({ task_id: "t_...", timeout_seconds: 90 })
→ { state: "running", timed_out: true, ... }        # call again
wait_task({ task_id: "t_...", timeout_seconds: 90 })
→ { state: "completed", result: "...", result_chars: 18234, cost_usd: 0.84, timed_out: false, ... }
```

`ask` is `start_task` (research mode only, same run arguments) plus one wait. If it returns `timed_out: true` with a `hint`, the task is still running: continue with `wait_task` on its `id`. Do not call `ask` again; that starts a second task.

Between waits you may do other work; the task does not need you. If the user's conversation will end before the task does, give them the task `id` and `name` so it can be found later with `get_task`, `list_tasks`, or `search_tasks`.

## Questions, steering, follow-ups

A task cannot ask you anything mid-turn; research tasks are told to assume and state assumptions. Read the result for stated assumptions or open questions, then answer them with `send_message`:

| `mode` | Task running | Task finished |
| --- | --- | --- |
| `auto` (default) | Delivered after the current turn ends | Resumes the session |
| `join` | Same | Error |
| `interrupt` | Stops the current turn now, continues with the message | Resumes |
| `resume` | Error | Resumes |

Use `interrupt` only to correct a task that is going the wrong way; it kills the current turn mid-work, then continues in the same session. A resume re-enters the queue and gets a fresh `max_minutes` window. Then `wait_task` again. At most 20 messages may be pending per task.

## Writing the prompt

The prompt is the only context the task gets: it cannot see your conversation, files, or tools. Write it as a complete brief:

- Goal and the deliverable, in one or two sentences up front.
- All context: names, versions, constraints, what is already known or ruled out, what the user prefers.
- Scope: what to cover, what to skip, how deep. For code: which files or directories, what must not change.
- Output format of the **final message**, which becomes `result` verbatim: e.g. "End with a markdown report: summary first, then findings with source URLs, then open questions."
- For path tasks, ask for a summary of every file changed, since you cannot see the diff otherwise.

Files the task writes stay on the server; you cannot read them directly. Ask for everything you need in the final message, or follow up with `send_message` asking it to print a file. Never put secrets in prompts: prompts are stored on disk, logged by length, and searchable.

## Choosing model, effort, time, budget

Read the `start_task` schema first: it lists the allowed models and the server's default, and only advertises the effort values this server allows.

- `model`: default `opus` (server's `CC_MCP_DEFAULT_MODEL`). Use `sonnet` for routine lookups, summaries, mechanical edits; `haiku` for trivial checks. A model outside `CC_MCP_ALLOWED_MODELS` is rejected.
- `effort`: `low` < `medium` < `high` < `xhigh` < `max`, capped by `CC_MCP_MAX_EFFORT` (default `high`, which is also the default effort). Use `low`/`medium` for lookups; `high` for real research or code changes; higher only for hard reasoning and only if allowed.
- `max_minutes`: wall-clock limit per run (initial run or each resume). Default `CC_MCP_DEFAULT_MINUTES` (30), ceiling `CC_MCP_MAX_MINUTES` (default 240). Deep research: 45-90. Quick checks: 5-10.
- `max_budget_usd`: optional spend cap for the whole task across all resumes (API-equivalent USD). Set it for open-ended work. When the operator set `CC_MCP_MAX_BUDGET_USD`, that is the default and the ceiling.

## Cost and safety rules

- Each task consumes the operator's subscription quota. Do not start tasks speculatively, do not fan out more than the work needs, and do not duplicate a task that is already running: `list_tasks({ state: "running" })` first if unsure.
- Concurrency is limited (`CC_MCP_MAX_CONCURRENT`, default 2); extra tasks queue (`queue_position` in the view), and starts are refused once `CC_MCP_MAX_QUEUE` (default 20) are waiting.
- Path tasks run with `acceptEdits`: edits land without confirmation. Prefer `isolation: "worktree"` (a throwaway detached git worktree under the server's data directory) unless the user explicitly wants edits in place. Never point a task at a directory the user did not name.
- `cancel_task` a task the user no longer needs; it stops spending at once and keeps the session for a later resume.
- Report `cost_usd` when it is notable.

## Failures

| What you see | Meaning | Do |
| --- | --- | --- |
| `state: "failed"`, `stop_reason: "usage_limit"` | The operator's Claude plan hit a limit. `usage_limit` has `limit`, `resets_at` (UTC ISO 8601), `timezone` when known. | Tell the user when it resets. After `resets_at`, `send_message` (`auto`, e.g. "Continue where you left off.") resumes the same session. Do not retry before then. |
| `state: "timed_out"` | Hit `max_minutes`. | `get_events` with `tail: true` to see progress, then `send_message` to continue (fresh window), narrowing scope if needed. |
| `stop_reason: "budget_exhausted"` | `max_budget_usd` spent. Resuming fails again immediately. | Start a new task with a larger budget and the prior findings in the prompt, if the user agrees. |
| `stop_reason: "runner_lost"` | The runner died (e.g. machine reboot). | `send_message` to resume. |
| `stop_reason: "prepare_failed"` | `repo_url` clone failed; see `error`. | Check the URL; it must be `https://host/owner/repo` on an allowed host. |
| `state: "cancelled"` | Someone cancelled it. | Resume with `send_message` only if the user wants it. |
| Other `failed` | See `error`. `claude binary ... not found` or auth errors are server-side. | Tell the user to run `cc-mcp doctor` on the server (see the `cc-mcp-setup` skill). |
| `task not found` | Wrong id, or created by another token (tasks are per-token unless `CC_MCP_SHARED_TASKS=true`). | `list_tasks` / `search_tasks` to find it. |
| `the task queue is full` | Too many queued tasks. | Wait for some to finish; do not retry in a loop. |
| Validation errors (`effort ... exceeds`, `model ... is not allowed`, `max_minutes must be`) | Above a server ceiling. | Retry once with an allowed value from the schema. |

Messages queued behind a turn that fails, times out, or is cancelled are dropped (a `messages_dropped` event); resend them after resuming.

## Finding past work

- `list_tasks({ state, tag, limit, offset })`: newest first.
- `search_tasks({ query: "pgbouncer \"transaction mode\"", tag, limit })`: every term must match name, tags, prompt, result, or transcript; quotes keep phrases. Scans the 500 most recent tasks.
- `update_task({ task_id, name, tags | add_tags | remove_tags })`: label tasks so they are findable. `name: ""` clears the name.

Name and tag every task you start (`name` up to 80 chars; up to 10 tags of `A-Za-z0-9._:-`, 1-32 chars).

Full arguments, response fields, and event formats: [references/tools.md](references/tools.md).
