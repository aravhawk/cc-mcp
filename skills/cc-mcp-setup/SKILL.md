---
name: cc-mcp-setup
description: Install, configure, run, and troubleshoot a cc-mcp server (self-hosted MCP server that runs Claude Code tasks) on Linux or macOS. Load when asked to install cc-mcp, run "cc-mcp setup", create or rotate tokens, pair OAuth clients, manage the background service, expose it through a Cloudflare Tunnel, connect an MCP client to it, update it, or fix a failing "cc-mcp doctor" check, 401/421/429 errors, or tasks that fail on the server.
---

# Setting up and operating cc-mcp

Run these commands on the host that will run Claude Code (a Pi, a home server, a Mac), as the user that owns the Claude login. Configuration is only `CC_MCP_*` environment variables, read from the shell and from `~/.config/cc-mcp/env` (override with `CC_MCP_ENV_FILE`). The background service reads **only the file**, so put everything the server needs there, mode 600.

After every change, run `cc-mcp doctor` and fix each `✖` (fail) before each `!` (warn). It exits 1 when any check fails. `cc-mcp doctor --json` gives machine-readable output; `cc-mcp doctor --live` also sends one real prompt through Claude Code (costs a little quota).

## Install

Requirements: Node 26+, Claude Code installed and signed in for this user (`claude auth login`, or `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` saved in the env file), and for remote access a hostname on Cloudflare.

```sh
npm i -g @aravhawk/cc-mcp
# or from source (needs pnpm: npm i -g pnpm@11.29.2):
git clone https://github.com/aravhawk/cc-mcp.git && cd cc-mcp
pnpm install --frozen-lockfile && pnpm build && pnpm add -g .   # keep the clone; run "pnpm setup" first if the global bin dir is not in PATH
```

## Setup wizard

```sh
cc-mcp setup --public-url https://cc.example.com          # interactive
cc-mcp setup --public-url https://cc.example.com --port 8787 --label laptop --yes   # unattended
cc-mcp setup --no-service                                 # local only, no background service
```

Flags: `--public-url <url>`, `--port <n>`, `--label <name>` (first token's label, default `client`), `--expires <duration>` (e.g. `90d`), `--no-service`, `--yes`/`-y`. Without a TTY it behaves as `--yes`. Steps: (0) repair invalid config lines, (1) check Claude Code, (2) public URL and port (suggests 8787 or the next free port; writes `CC_MCP_PUBLIC_URL` and `CC_MCP_TRUST_PROXY=true`), (3) first token, skipped if an active token exists or OAuth is on, (4) install and start the service, (5) print Cloudflare Tunnel commands, then run doctor. Safe to rerun; it keeps what exists.

The token is printed **once**. As an agent: show it to the user and tell them to store it; do not write it to files, commit it, or paste it into other tools.

## Tokens and OAuth

```sh
cc-mcp token create --label hark [--expires 90d]   # token on stdout, shown once
cc-mcp token list
cc-mcp token revoke <id|label>
cc-mcp token rotate <id|label> [--grace 1h] [--expires 90d]   # old one revoked, or valid for --grace
```

Use one label per client: tasks belong to the label that created them, and a rotated token keeps its tasks.

OAuth (for clients whose connector flow requires it) is off by default: set `CC_MCP_OAUTH=true` and `CC_MCP_PUBLIC_URL`, restart the service. Approval happens on the host:

```sh
cc-mcp pair                    # list pending requests
cc-mcp pair K7QF-9XMD          # show client + redirect URI, confirm
cc-mcp pair K7QF-9XMD --deny
cc-mcp pair K7QF-9XMD --yes    # non-interactive approve
```

Only approve a code the user just saw on a page they opened themselves; confirm client name and redirect URI with them first. Codes expire after 10 minutes.

## Service

```sh
cc-mcp service install | status | logs [-n 100] [-f] | restart | uninstall
```

systemd user unit on Linux, launchd agent on macOS. Restarts and updates never interrupt running tasks. `status` exits 3 when not running. On Linux the service needs linger to survive logout and start at boot; if install could not enable it, run `sudo loginctl enable-linger $USER`. Run service commands from a real login (ssh or console), not `su`/`sudo`. After editing the env file: `cc-mcp service restart`.

## Tunnel and client

cloudflared must point at `http://127.0.0.1:<port>` (the port setup chose; `CC_MCP_PORT`, default 8787). Keep `CC_MCP_HOST=127.0.0.1`.

```sh
cloudflared tunnel login
cloudflared tunnel create cc-mcp
cloudflared tunnel route dns cc-mcp cc.example.com
# ~/.cloudflared/config.yml ingress: cc.example.com -> http://127.0.0.1:8787 (see deploy/cloudflared-config.yml)
sudo cloudflared --config ~/.cloudflared/config.yml service install
curl -s https://cc.example.com/healthz     # {"status":"ok"}
```

`CC_MCP_TRUST_PROXY=true` is mandatory behind a tunnel; without it every visitor shares 127.0.0.1, and five bad attempts from anyone lock out the user's own client.

Client config: URL `https://cc.example.com/mcp`, transport Streamable HTTP, header `Authorization: Bearer <token>`. Local only: `http://127.0.0.1:8787/mcp`.

## Capabilities (off by default)

| Want | Set in the env file |
| --- | --- |
| Tasks in local directories (`path`) | `CC_MCP_ALLOWED_ROOTS=/home/pi/projects` (absolute, comma-separated; never `/` or `$HOME`) |
| Clone repos (`repo_url`) | `CC_MCP_REPO_URL_HOSTS=github.com` |
| More tools for path tasks | `CC_MCP_REPO_TOOLS=Read,Glob,Grep,Edit,Write,Bash(git status *)` |
| More parallel tasks | `CC_MCP_MAX_CONCURRENT=2` (1-32; keep at 2 or less on a Pi 5) |
| Longer runs, budget cap | `CC_MCP_MAX_MINUTES`, `CC_MCP_DEFAULT_MINUTES`, `CC_MCP_MAX_BUDGET_USD` |
| Models and effort | `CC_MCP_DEFAULT_MODEL`, `CC_MCP_ALLOWED_MODELS`, `CC_MCP_MAX_EFFORT` |
| All clients see all tasks | `CC_MCP_SHARED_TASKS=true` |

Widen tools only when the user asks; `Bash` lets tasks run arbitrary commands as this user. Do not pass `ANTHROPIC_API_KEY` via `CC_MCP_PASS_ENV` unless the user wants API billing instead of their subscription. Full variable list: [references/configuration.md](references/configuration.md).

## Updates

```sh
cc-mcp update --check       # running, latest, policy, next
cc-mcp update               # apply now (requires the service to be installed)
cc-mcp update --to 1.0.0    # specific x.y.z, also how to roll back
```

The service checks automatically (2 minutes after start, then daily), verifies the release, health-checks it, and rolls back on failure. `CC_MCP_AUTO_UPDATE=false` disables background checks; `CC_MCP_PIN_VERSION=1.2.3` pins.

## Troubleshooting

Start with `cc-mcp doctor`; each check and its fix is in [references/doctor.md](references/doctor.md). Then `cc-mcp service logs -n 200`. The audit log is `~/cc-mcp/data/audit.log` (`CC_MCP_HOME/data`), JSON lines.

| Symptom | Cause and fix |
| --- | --- |
| Any command: `CC_MCP_... ` error naming a variable | Invalid value. `cc-mcp setup` walks through fixing it, or edit the env file. |
| HTTP 401 `unauthorized` | Missing, wrong, revoked, or expired token. `cc-mcp token list`; create a new one. Check the header is exactly `Authorization: Bearer <token>`. |
| HTTP 421 `misdirected_request` | Host not allowed. Set `CC_MCP_PUBLIC_URL` to the tunnel hostname (or add it to `CC_MCP_ALLOWED_HOSTS`), restart. |
| HTTP 429 `too_many_requests` | Rate limit (`CC_MCP_RATE_LIMIT_PER_MINUTE`, 300) or auth lockout after `CC_MCP_AUTH_MAX_FAILURES` (5) failures; lockout starts at 1 minute and doubles up to 1 hour. Honor `Retry-After`. If the user's own client is locked out behind a tunnel, `CC_MCP_TRUST_PROXY` is probably not `true`. |
| HTTP 403 `forbidden_origin` | A browser client's `Origin` is not in `CC_MCP_ALLOWED_ORIGINS`. |
| HTTP 415 / 413 | Client must POST `application/json`; body over `CC_MCP_MAX_BODY_BYTES`. |
| `wait_task` cut off by the proxy | `CC_MCP_MAX_WAIT_SECONDS` above the tunnel's idle timeout (Cloudflare about 100 s). Keep it at 90 or less. |
| Tasks fail: `claude binary ... not found` | The service's `PATH` lacks `claude`. Set `CC_MCP_CLAUDE_BIN` to its absolute path, or rerun `cc-mcp service install` from a shell where `claude` resolves (the unit captures `PATH` at install). |
| Tasks fail with auth errors, CLI works in your shell | `CLAUDE_CODE_OAUTH_TOKEN` is only in your shell. Add it to the env file (setup offers to), `cc-mcp service restart`. |
| Tasks fail with `stop_reason: "usage_limit"` | The Claude plan hit a limit; nothing to fix. Clients resume after `resets_at`. |
| `path-based tasks are disabled` / `repo_url is disabled` | Set `CC_MCP_ALLOWED_ROOTS` / `CC_MCP_REPO_URL_HOSTS`, restart. |
| `the task queue is full` | Raise `CC_MCP_MAX_QUEUE` or cancel tasks. |
| Service stops at logout | `sudo loginctl enable-linger $USER`. |
| Disk filling up | Delete old directories under `~/cc-mcp/data/tasks` and `~/cc-mcp/research`. |
