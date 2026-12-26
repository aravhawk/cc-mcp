# Tool reference

All tools return a single JSON text block. Errors set `isError` and carry a short message; anything unexpected is reduced to "internal error" and logged on the server instead of being returned.

Task states: `queued`, `running`, `completed`, `failed`, `cancelled`, `timed_out`.

## start_task

| Argument | Notes |
| --- | --- |
| `prompt` (required) | Up to 200,000 characters. Delivered to Claude Code on stdin. |
| `name`, `tags` | Optional label (80 chars) and up to 10 tags of 1-32 characters from `A-Za-z0-9._:-`. |
| `model` | Alias or full name allowed by `CC_MCP_ALLOWED_MODELS`. Default `opus`. |
| `effort` | `low` to `max`, bounded by `CC_MCP_MAX_EFFORT` (default `high`). The tool schema only advertises allowed values. |
| `max_minutes` | Wall-clock limit for one run. Default `CC_MCP_DEFAULT_MINUTES` (30), ceiling `CC_MCP_MAX_MINUTES` (default 240). A run is the initial start or one resume; interrupted turns share a run. |
| `max_budget_usd` | Optional spend cap for the whole task, passed to Claude Code as `--max-budget-usd` (remaining budget on each turn). |
| `path`, `isolation` | Work in an existing directory under an allowed root. `isolation: "worktree"` starts in the same relative directory in a throwaway Git worktree. The directory must exist in `HEAD`. |
| `repo_url` | Clone and work in a repository. Disabled unless the operator sets `CC_MCP_REPO_URL_HOSTS`. |

Returns the task view immediately (`state: "queued"` or `"running"`).

## get_task / wait_task

`get_task` never blocks. `wait_task` polls until the task is finished or `timeout_seconds` elapses (default 60, capped by `CC_MCP_MAX_WAIT_SECONDS`, default 90, so a tunnel idle timeout never fires). It returns `timed_out: true` when the task is still active; call it again.

Fields: `id`, `name`, `tags`, `state`, `workspace` (`research`, `path`, `worktree`, `repo_url`), `model`, `effort`, timestamps, `turns`, `cost_usd`, `cwd`, `session_id`, `event_count`, and when applicable `result` (final text, truncated to `result_max_chars`, default 50,000; `result_chars` is the full length), `error`, `stop_reason`, `queue_position`.

A turn that hits a Claude subscription limit fails the task with `stop_reason: "usage_limit"` and an error that includes the reset time when Claude Code reports one. The task view then also carries `usage_limit: { limit, resets_at, timezone }` (`resets_at` is UTC ISO 8601; each field is present only when known). The session is kept: `send_message` resumes it once the limit resets.

## get_events

Pages through the transcript. `after` is exclusive and defaults to 0; `next_after` in the response is the cursor for the next call and `has_more` says whether there is more. `tail: true` returns the newest events instead. `types` filters (`assistant`, `tool_result`, `user`, `result`, `system`, `cc_mcp`). `format: "raw"` returns the original Claude Code stream-json events.

Compact assistant events carry `text` and `tool_calls` (tool name and truncated input); `tool_result` events carry the truncated output. `cc_mcp` events mark turn starts and ends, clone progress and dropped messages.

## send_message

| Mode | Task is running | Task is finished |
| --- | --- | --- |
| `auto` (default) | Queued; delivered when the current turn ends | Resumes the session with the message |
| `join` | Same as above | Error |
| `interrupt` | Stops the current turn, then continues with the message | Resumes |
| `resume` | Error | Resumes |

"Resume" starts a new Claude Code turn in the same session (`claude --resume`), so context carries over. Resumed tasks go back through the queue and count against the concurrency cap. Messages queued behind a turn that fails, times out or is cancelled are dropped (recorded as a `messages_dropped` event). Claude Code reads input between turns, so "join" delivers at the next turn boundary rather than mid-turn.

## cancel_task

Queued tasks are cancelled immediately. Running tasks get SIGTERM to the runner, which stops Claude Code and its process group (SIGKILL after a grace period). The session is kept, so `send_message` can resume it.

## list_tasks / search_tasks / update_task

`list_tasks` filters by `state` and `tag`. `search_tasks` requires every term to match somewhere in the name, tags, prompt, result or transcript, accepts "quoted phrases", and ranks by weighted occurrence counts (name and tags weigh most). It returns up to two snippets per hit and scans the 500 most recent tasks. `update_task` changes `name` (`""` clears it), replaces `tags` or applies `add_tags` / `remove_tags`; it never touches the working directory.

## ask

Starts a research task and waits up to `timeout_seconds` for it. If the task finishes you get the result directly; otherwise you get the task view with `timed_out: true` and should continue with `wait_task`.

## Ownership

Each task belongs to the token label (or OAuth client) that created it, so a token created by rotation keeps access to the tasks of the token it replaced. Other tokens get "task not found" for it and do not see it in lists or searches. Set `CC_MCP_SHARED_TASKS=true` if all your clients should see all tasks.
