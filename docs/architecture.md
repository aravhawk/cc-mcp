# Architecture

cc-mcp has three parts that talk to each other only through files and HTTP.

```
src/http      request pipeline: host/origin checks, rate limit + lockout, auth, body cap, /mcp, /healthz
src/auth      token store (hashes), OAuth 2.1 endpoints, pairing codes
src/mcp       the tool definitions; one stateless MCP server per request
src/tasks     manager (API used by tools), scheduler (queue, spawning), runner (supervises claude)
src/commands  CLI commands: token, pair, doctor, setup, service, update
src/service   systemd and launchd backends, unit rendering, health checks
src/update    release sources (npm, git), verification, swap and rollback
```

## A request

1. The HTTP layer rejects bad hosts and origins, applies the per-IP lockout and rate limit, then authenticates the `Authorization` header against hashed bearer tokens or OAuth access tokens. The result is a **principal** (a token label or OAuth client).
2. A fresh MCP server is built for the request and bound to that principal. There are no sessions: the transport is stateless, so any request can land after a restart.
3. Tools call the **task manager**, which checks ownership, validates input against the operator's limits and reads or writes task files.

## A task

Everything about a task lives in `<data>/tasks/<id>/`: `meta.json` (immutable settings), `status.json` (state, cost, turns), `events.jsonl` (transcript), `inbox/` (queued messages) `search.txt` (plain text for search) and a cancel marker.

1. `start_task` writes the task directory and queues it. The **scheduler** starts queued tasks while fewer than `CC_MCP_MAX_CONCURRENT` run.
2. It spawns the runner (`runner-main.js`) **detached**, in its own process group. The runner is the only thing that touches status for a running task.
3. The runner loops: take messages from the inbox, run one `claude -p --output-format stream-json` turn with the prompt on stdin, append events, update cost. When the inbox stays empty it marks the task completed.
4. `send_message` drops a file in `inbox/`. A running runner picks it up after the current turn (or kills the turn first for `interrupt`); a finished task is re-queued and resumed with `--resume` on the same session id.

Because the server only reads and writes files, it can restart at any time. On startup it re-adopts live runners and marks tasks whose runner died (reboot, `kill -9`) as `failed` with `stop_reason: runner_lost`. This is also why the service unit sets `KillMode=process` (launchd: `AbandonProcessGroup`): the default would kill the runners together with the server.

## Service and updates

The unit runs `<home>/app/current/dist/cli.js serve`, where `current` is a symlink. An update stages a verified release under `app/releases/`, renames a new link over `current`, restarts the service and checks `/healthz` plus the version in `data/state/server.json`; on failure it renames the old link back. The check runs as a separate detached process, because it is the one that restarts the server. Details in [updates.md](updates.md).

Status files are updated under a cross-process lock and written atomically, so the server, runners and the CLI can share them.

## Why these choices

- **Files over a database.** One directory to back up, inspect with `jq` and delete from. Fine for tens of tasks, which is the target.
- **Detached runners over in-process children.** Long research jobs should not die because you upgraded the server.
- **Stateless MCP transport.** No session table to lose; clients that reconnect just work.
- **Prompt on stdin.** `--allowedTools` is variadic and would swallow a positional prompt, and argv is visible in `ps`.
