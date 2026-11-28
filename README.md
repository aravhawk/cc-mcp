# cc-mcp

A self-hosted [MCP](https://modelcontextprotocol.io) server that turns Claude Code into an asynchronous task runner for remote agents.

Point a cloud assistant (Hark, Claude, anything that speaks remote MCP over Streamable HTTP) at your own machine, and let it hand off long research and analysis jobs to Claude Code running on your subscription. The agent starts a task, goes about its day, and comes back later for the result.

```
 cloud MCP client ──HTTPS──▶ Cloudflare Tunnel ──▶ cc-mcp (127.0.0.1) ──▶ detached runner ──▶ claude -p
   Authorization: Bearer ...                         auth · limits · audit      one per task        stream-json
```

## Why

- **Async by design.** `start_task` returns immediately; the work runs in a detached per-task runner that survives restarts of the server. Poll, block with a timeout, or page through the transcript.
- **Built for research, not just code.** A task without a repository runs in a fresh managed scratch directory with web search and file tools and no shell. The final message comes back as the task result.
- **Safe to expose.** Hashed per-client tokens, optional OAuth 2.1 with operator pairing, per-IP rate limiting with exponential lockout, host and origin checks, a body cap, an audit log, and deny-by-default capabilities. See [docs/security.md](docs/security.md).
- **Runs on a Raspberry Pi.** Plain Node 22, no native modules, no database. Everything is files under one directory.
- **Uses your Claude subscription.** Authenticate once with `claude login` or a long-lived `claude setup-token` token. cc-mcp never uses `--bare` and never passes an API key to tasks unless you opt in.

## Quickstart (Raspberry Pi 5 + Cloudflare Tunnel)

Full walkthrough with systemd and cloudflared: [docs/deploy-pi.md](docs/deploy-pi.md). The short version:

```sh
# 1. Install (Node 22+ and Claude Code are prerequisites)
npm install -g cc-mcp                  # until it is published: see "Install from source" below
claude login                           # or: claude setup-token, then export CLAUDE_CODE_OAUTH_TOKEN

# 2. Check the machine
cc-mcp doctor

# 3. Create a token for your client (shown once)
cc-mcp token create --label hark --expires 90d

# 4. Run the server, bound to loopback only
CC_MCP_PUBLIC_URL=https://cc.example.com CC_MCP_TRUST_PROXY=true cc-mcp serve

# 5. Expose it with cloudflared (see deploy/cloudflared-config.yml), then in your client add:
#    URL:    https://cc.example.com/mcp
#    Header: Authorization: Bearer <the token from step 3>
```

Smoke test from anywhere:

```sh
curl -s https://cc.example.com/healthz                       # {"status":"ok"}
curl -s -X POST https://cc.example.com/mcp \
  -H 'authorization: Bearer <token>' -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

### Install from source

```sh
git clone https://github.com/aravhawk/cc-mcp && cd cc-mcp
npm ci && npm run build && npm link     # provides the cc-mcp command
```

## Tools

| Tool | What it does |
| --- | --- |
| `start_task` | Start an async task. No `path`/`repo_url` means research mode. Returns the task id at once. |
| `get_task` | State, cost, and the final result text once finished. Non-blocking. |
| `wait_task` | Block up to `timeout_seconds` (capped at 90 by default) for the task to finish. |
| `get_events` | Page through the transcript: assistant text, tool calls, tool results. |
| `send_message` | Follow up on a task: join a running one, interrupt it, or resume a finished one in the same session. |
| `cancel_task` | Stop a queued or running task. It can be resumed later. |
| `list_tasks` | Your tasks, newest first, filtered by state or tag. |
| `search_tasks` | Full-text search over names, tags, prompts, results and transcripts. |
| `update_task` | Rename or retag a task. |
| `ask` | Start a research task and block for the answer in one call. |

Details and examples: [docs/tools.md](docs/tools.md).

### Research mode

`start_task` with only a `prompt` creates `~/cc-mcp/research/<task-id>-<name>/` and runs Claude Code there, with web search, web fetch and file tools but no shell. Defaults: model `opus`, effort `high` (the server refuses anything above `high` unless the operator raises `CC_MCP_MAX_EFFORT`), 30 minutes, at most 2 tasks at once and 20 queued. Tell it what you want back; the last message becomes `result`.

### Working in a repository

Path-based tasks are off until you set `CC_MCP_ALLOWED_ROOTS`. With it, `path` must resolve (after symlinks) inside an allowed root, and `isolation: "worktree"` runs the task in a throwaway git worktree instead of editing the directory in place. `repo_url` (clone a repository first) needs `CC_MCP_ALLOW_REPO_URL=true` and is limited to https URLs on `CC_MCP_REPO_URL_HOSTS`.

## Authentication

- **Bearer tokens** (simple clients): `cc-mcp token create|list|revoke|rotate`. Tokens are 256-bit random values, stored only as SHA-256 hashes, compared in constant time, optionally expiring. `rotate --grace 1h` lets you swap a token in a client without downtime.
- **OAuth 2.1** (clients that insist on it): set `CC_MCP_OAUTH=true`. Dynamic client registration, PKCE (S256 only) and rotating refresh tokens, with consent given on the Pi by running `cc-mcp pair <code>`. See [docs/oauth.md](docs/oauth.md).

## Configuration

Everything is a `CC_MCP_*` environment variable. The ones you will touch first:

| Variable | Default | Purpose |
| --- | --- | --- |
| `CC_MCP_PUBLIC_URL` | unset | Public origin (for example https://cc.example.com). Adds its hostname to allowed hosts; required for OAuth. |
| `CC_MCP_TRUST_PROXY` | false | Honour `CF-Connecting-IP` from a loopback peer (cloudflared). Set this behind a tunnel. |
| `CC_MCP_MAX_CONCURRENT` | 2 | Tasks running at once; the rest queue. |
| `CC_MCP_ALLOWED_ROOTS` | none | Directories path-based tasks may use. |
| `CC_MCP_DEFAULT_MODEL` | opus | `opus`, `sonnet`, `haiku` or a full `claude-*` name. |
| `CC_MCP_MAX_EFFORT` | high | Highest effort a client may request. |

The full list is in [docs/configuration.md](docs/configuration.md).

## Operating it

- `cc-mcp doctor` checks Node, the Claude Code binary and version, authentication, directories, and common exposure mistakes. `--live` runs a one-line prompt against the real CLI.
- State lives in `~/cc-mcp/data`: `audit.log` (JSONL), `state/auth.json` (hashed tokens), `tasks/<id>/` (status, transcript, session). Research output stays in `~/cc-mcp/research`.
- Stop or restart the server freely: runners are detached, and the next start picks the tasks back up. A task whose runner died with the host is marked `failed` (`stop_reason: runner_lost`) and can be resumed with `send_message`.

## Development

```sh
npm ci
npm run lint && npm run typecheck && npm test
```

Tests run against a fake `claude` binary, so they need no network or subscription. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Read [docs/security.md](docs/security.md) before putting this on the internet. Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## License

MIT © Arav Jain
