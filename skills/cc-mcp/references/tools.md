# cc-mcp tool reference

All tools return a single JSON text block. Task states: `queued`, `running`, `completed`, `failed`, `cancelled`, `timed_out`. Finished means one of the last four. Server limits in parentheses are defaults the operator can change.

## start_task

| Argument | Type | Notes |
| --- | --- | --- |
| `prompt` | string, required | 1-200,000 chars. Sent on stdin. The final message becomes `result`. |
| `name` | string | Up to 80 chars, no control characters. Searchable. |
| `tags` | string[] | Up to 10, each 1-32 chars of `A-Za-z0-9._:-`. |
| `model` | string | Alias or full name matching `CC_MCP_ALLOWED_MODELS` (`opus,sonnet,haiku,claude-*`). Default `CC_MCP_DEFAULT_MODEL` (`opus`). |
| `effort` | enum | `low`, `medium`, `high`, `xhigh`, `max`, up to `CC_MCP_MAX_EFFORT` (`high`). Default `high` or the cap if lower. |
| `max_minutes` | int | 1 to `CC_MCP_MAX_MINUTES` (240). Default `CC_MCP_DEFAULT_MINUTES` (30). Per run; interrupted turns share a run. |
| `max_budget_usd` | number > 0 | Cap for the whole task. Passed to Claude Code as `--max-budget-usd` with the remaining amount on each turn. |
| `path` | string | Absolute path of an existing directory inside `CC_MCP_ALLOWED_ROOTS`. Symlinks are resolved before the check. |
| `isolation` | `in_place` \| `worktree` | Only with `path`. `worktree` runs `git worktree add --detach` at HEAD; needs a repo with at least one commit. |
| `repo_url` | string | `https://host/owner/repo`, host in `CC_MCP_REPO_URL_HOSTS`, no credentials, port, query or fragment. Shallow clone. Not with `path`. |

Returns the full task view.

## ask

Same run arguments as `start_task` (`prompt`, `name`, `tags`, `model`, `effort`, `max_minutes`, `max_budget_usd`) plus `timeout_seconds` (default 60, max `CC_MCP_MAX_WAIT_SECONDS`). Always research mode. Returns the view with `timed_out`; when still running it adds `hint`.

## get_task / wait_task

- `get_task({ task_id, result_max_chars })`: never blocks.
- `wait_task({ task_id, timeout_seconds, result_max_chars })`: blocks until finished or the timeout (default 60, max `CC_MCP_MAX_WAIT_SECONDS`, 90). Adds `timed_out`.
- `result_max_chars`: 100-500,000, default 50,000. Raise it when `result_chars` exceeds the returned length.

View fields: `id`, `name`, `tags`, `state`, `workspace` (`research`, `path`, `worktree`, `repo_url`), `model`, `effort`, `created_at`, `started_at`, `finished_at`, `turns`, `cost_usd`, `prompt_preview`, `cwd`, `session_id`, `event_count`, `max_minutes`, and when present `max_budget_usd`, `result`, `result_chars`, `error`, `stop_reason`, `usage_limit` (`limit`, `resets_at`, `timezone`), `queue_position` (queued tasks, from `get_task`).

`stop_reason` values set by cc-mcp: `usage_limit`, `budget_exhausted`, `runner_lost`, `prepare_failed`, `runner_error`. Other values come from Claude Code's own result event.

## get_events

| Argument | Notes |
| --- | --- |
| `task_id` | required |
| `after` | Exclusive seq cursor, default 0. Use `next_after` from the previous page. |
| `limit` | 1-200, default 30. |
| `tail` | `true` returns the newest events. |
| `types` | Filter: `assistant`, `tool_result`, `user`, `result`, `system`, `cc_mcp`. |
| `format` | `compact` (default) or `raw` (original stream-json). |
| `max_chars` | Per text field, 100-50,000, default 2000. |

Response: `events` and `state`, plus `next_after` and `has_more` when paging (`tail: true` returns `total` instead). Compact events: `assistant` has `text` and `tool_calls` (`tool`, truncated `input`); `tool_result` has `results` (`is_error`, `content`); `result` has `subtype`, `is_error`, `result`, `cost_usd`, `num_turns`, `duration_ms`; `cc_mcp` markers include `turn_start`, `turn_end`, `clone_start`, `messages_dropped`.

Progress check: `get_events({ task_id, tail: true, limit: 10, types: ["assistant"] })`.

## send_message

`send_message({ task_id, message, mode })`. `message` 1-200,000 chars. `mode`: `auto` (default), `join`, `interrupt`, `resume` (see SKILL.md table). Returns the view plus `action`: `queued_for_next_turn`, `interrupting`, or `resumed`. Errors: `task is still active; use mode "join" or "interrupt"` (resume on an active task), `task is not running; use mode "resume" or "auto" ...` (join on a finished task), `too many pending messages for this task` (20), `the task queue is full`.

## cancel_task

`cancel_task({ task_id })`. Queued: cancelled immediately. Running: SIGTERM to the runner, which stops Claude Code's process group (SIGKILL after a grace period); the call waits a few seconds for it. Already finished: returns the view with `note`. The session is kept.

## list_tasks / search_tasks / update_task

- `list_tasks({ state, tag, limit, offset })`: `limit` 1-100, default 20. Returns `tasks` (brief views) and `total`.
- `search_tasks({ query, tag, limit })`: `query` 1-300 chars, `limit` 1-50, default 10. Every term must match; `"quoted phrases"` stay together; name and tags weigh most; up to two snippets per hit; scans the 500 most recent tasks.
- `update_task({ task_id, name, tags, add_tags, remove_tags })`: `tags` replaces all; `add_tags`/`remove_tags` patch; at most 10 total. Never touches the run.

## Ownership

Tasks belong to the token label (or OAuth client) that created them; a rotated token keeps access. Other clients get `task not found`. `CC_MCP_SHARED_TASKS=true` makes all tasks visible to all clients.

## Examples

Research with a follow-up:

```
start_task({
  prompt: "Compare PgBouncer, pgcat and Supavisor for a 200-connection Postgres 16 app on Kubernetes. Cover pooling modes, prepared-statement support, HA, and operational cost. Assume no budget for commercial support. End with a markdown report: one-paragraph recommendation first, then a comparison table, then findings with source URLs, then assumptions you made.",
  name: "postgres-pooler-comparison", tags: ["research", "postgres"], effort: "high", max_minutes: 45, max_budget_usd: 5
})
wait_task({ task_id: "<id>", timeout_seconds: 90 })      # repeat while timed_out
send_message({ task_id: "<id>", message: "Assume we use prepared statements heavily. Does the recommendation change? Answer in under 300 words." })
wait_task({ task_id: "<id>", timeout_seconds: 90 })
```

Code change in an isolated worktree:

```
start_task({
  prompt: "In this repository, make src/http/client.ts retry idempotent requests (GET, HEAD) up to 3 times with exponential backoff on 502/503/504. Do not change public signatures. You cannot run tests. Finish with: every file you changed and why, then the full diff of each change.",
  path: "/home/pi/projects/api", isolation: "worktree",
  name: "client-retry-backoff", tags: ["code"], model: "opus", effort: "high", max_minutes: 30
})
```

Quick lookup:

```
ask({ prompt: "What is the current LTS version of Node.js and its end-of-life date? One line, with the source URL.", model: "sonnet", effort: "low", max_minutes: 5, timeout_seconds: 90 })
```

Resume after a usage limit:

```
get_task({ task_id: "<id>" })
→ { state: "failed", stop_reason: "usage_limit", usage_limit: { limit: "5-hour limit", resets_at: "2026-12-01T15:00:00.000Z" }, ... }
# after resets_at:
send_message({ task_id: "<id>", message: "The usage limit has reset. Continue where you left off." })
```
