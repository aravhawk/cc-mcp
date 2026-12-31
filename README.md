# cc-mcp

Run Claude Code as an async task runner for remote MCP clients, from a machine you own.

Cloud assistants can't reach your Pi, and your Pi has a Claude subscription doing nothing. cc-mcp is a small MCP server that closes the gap: the assistant calls `start_task`, goes away, and comes back for the result while Claude Code works on your hardware.

Published on npm as [`@aravhawk/cc-mcp`](https://www.npmjs.com/package/@aravhawk/cc-mcp). The command it installs is `cc-mcp`.

```
MCP client ──HTTPS──▶ Cloudflare Tunnel ──▶ cc-mcp (127.0.0.1) ──▶ detached runner ──▶ claude -p
 Bearer token or OAuth                       auth · limits · audit     one per task      stream-json
```

## Why

- **Tasks outlive requests.** Each task runs in its own detached process. Restart the server, lose the connection, close the laptop: the task keeps going, and `wait_task` never blocks longer than a tunnel tolerates.
- **Research first.** A task with no repository runs in a fresh scratch directory with web search and file tools and no shell. The last message is the result.
- **Safe to leave on the internet.** Per-client hashed tokens, optional OAuth 2.1 approved from your own shell, per-IP lockout, host and origin checks, an audit log, and a locked-down child environment. [Threat model](docs/security.md).
- **Plain Node.** Node 26, no native modules, no database; state is files in one directory.

## Quickstart

You need Node 26+, [Claude Code](https://docs.anthropic.com/en/docs/claude-code) installed for the user that will run the server, and a hostname on Cloudflare.

```sh
npm i -g @aravhawk/cc-mcp               # from the npm registry; provides the cc-mcp command
# or from source (needs pnpm: npm i -g pnpm@11.29.2):
# git clone https://github.com/aravhawk/cc-mcp.git && cd cc-mcp
# pnpm install --frozen-lockfile && pnpm build && pnpm add -g .

cc-mcp setup --public-url https://cc.example.com
```

A source install runs from the clone, so keep the directory. If `pnpm add -g .` says its global bin directory is not in `PATH`, run `pnpm setup`, open a new shell and retry.

`cc-mcp setup` checks that Claude Code is signed in, asks which port to listen on (it suggests 8787, or the next free port if that is taken, and Enter accepts it; `--port <n>` skips the question), writes the config, creates your first token (shown once), installs the background service, and prints the Cloudflare Tunnel commands for your hostname. Rerun it any time; it skips what exists. [Walkthrough](docs/deploy-pi.md).

Point cloudflared at `http://127.0.0.1:<port>`, the port setup printed (8787 unless it chose another) ([example config](deploy/cloudflared-config.yml)), then add this to your MCP client:

| | |
| --- | --- |
| URL | `https://cc.example.com/mcp` (Streamable HTTP) |
| Header | `Authorization: Bearer <token>` |

> **Behind a tunnel, `CC_MCP_TRUST_PROXY=true` is required.** cloudflared connects from loopback, so without it every visitor shares the address 127.0.0.1 and five failed attempts lock out your own client. `setup` sets it when you give a public URL; `cc-mcp doctor` warns when it is missing.

## Agent Setup / Install Prompt

Paste this into Claude Code, Codex or Grok Bot on the machine that will run the server (Linux or macOS):

```text
Install cc-mcp from source on this machine, run it and verify it.

1. Check that `node -v` is 26 or newer and `claude auth status` succeeds. If Claude Code is
   not signed in, ask me to run `claude auth login`, or on a headless box to add
   CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) to ~/.config/cc-mcp/env (mode 600)
   myself. If pnpm is missing: npm i -g pnpm@11.29.2
2. git clone https://github.com/aravhawk/cc-mcp.git && cd cc-mcp
   Read skills/cc-mcp-setup/SKILL.md and follow it for anything not covered here.
3. pnpm install --frozen-lockfile && pnpm check
4. pnpm add -g .
   If the global bin directory is not in PATH, run `pnpm setup` and retry in a new shell.
   Keep the clone: the installed command runs from it.
5. Ask me for my Cloudflare hostname, then run the one that applies:
     cc-mcp setup --public-url https://<hostname> --yes
     cc-mcp setup --yes          (no hostname: local only)
   This installs a background service. With a hostname it writes CC_MCP_PUBLIC_URL and
   CC_MCP_TRUST_PROXY=true to ~/.config/cc-mcp/env. Leave CC_MCP_ALLOWED_ROOTS unset
   unless I name project directories.
6. Verify: `cc-mcp doctor` has no failed checks, `cc-mcp service status` shows it running,
   and `curl -s http://127.0.0.1:<port>/healthz` returns {"status":"ok"}.

Setup prints an access token once. Show it to me and do not save it anywhere. Ask before
using sudo or creating the Cloudflare Tunnel. Finish with the port, the MCP URL and any
warnings left.
```

## Running it

`cc-mcp service` keeps the server up in the background, restarts it on failure, and starts it at boot (systemd on Linux, launchd on macOS). Restarting the service never interrupts a running task. Updates are on by default for the service and are verified, health-checked and rolled back on failure; turn them off or pin a version with one variable. See [docs/service.md](docs/service.md) and [docs/updates.md](docs/updates.md).

| Command | |
| --- | --- |
| `cc-mcp service status` / `logs -f` / `restart` | Look after the service. |
| `cc-mcp update --check` | What would update, and why not. |
| `cc-mcp doctor` | Claude, auth, service, updates, tunnel and exposure in one report. |

## Tools

| Tool | Purpose |
| --- | --- |
| `start_task` | Start a task and get its id back at once. No `path` means research mode. |
| `wait_task` / `get_task` | Block up to 90 s, or check without blocking. Finished tasks return their result text. |
| `get_events` | Page through the transcript: assistant text, tool calls, results. |
| `send_message` | Join a running task, interrupt it, or resume a finished one in the same Claude Code session. |
| `cancel_task` | Stop a task; it can be resumed later. |
| `list_tasks` / `search_tasks` / `update_task` | Browse, full-text search, rename and tag. |
| `ask` | Start a research task and wait for the answer in one call. |

Arguments, states and examples are in [docs/tools.md](docs/tools.md).

## Agent skills

Teach your coding agent (Claude Code, Cursor, Codex, OpenCode and others) to use cc-mcp with [skills.sh](https://skills.sh):

```sh
npx skills add aravhawk/cc-mcp
```

| Skill | For |
| --- | --- |
| [`cc-mcp`](skills/cc-mcp/SKILL.md) | Delegating work to a connected cc-mcp server: research vs path mode, the start/wait/follow-up loop, model and limit choices, usage-limit resumes, prompt writing. |
| [`cc-mcp-setup`](skills/cc-mcp-setup/SKILL.md) | Installing and running the server: setup wizard, tokens and pairing, service, tunnel, updates, doctor-driven troubleshooting. |

`pnpm test` checks that every tool, command, flag and variable the skills name exists in the code.

## Working in a repository

Off by default. Set `CC_MCP_ALLOWED_ROOTS` and clients can pass a `path` inside those directories, optionally with `isolation: "worktree"` to work in a throwaway git worktree. Set `CC_MCP_REPO_URL_HOSTS=github.com` to let tasks clone https repositories from those hosts. Tasks get `Read`, `Glob`, `Grep`, `Edit` and `Write` and nothing else unless you widen `CC_MCP_REPO_TOOLS`.

## Configuration

Everything is a `CC_MCP_*` environment variable, and invalid values stop startup with a message naming the variable. A typical env file:

```sh
CC_MCP_PUBLIC_URL=https://cc.example.com
CC_MCP_TRUST_PROXY=true
CC_MCP_MAX_CONCURRENT=2                   # tasks at once; the rest queue
CC_MCP_ALLOWED_ROOTS=/home/pi/projects    # optional: enables path tasks
CC_MCP_DEFAULT_MODEL=opus
CC_MCP_MAX_EFFORT=high
```

The full list is in [docs/configuration.md](docs/configuration.md); the same variables can live in `~/.config/cc-mcp/env`. OAuth for clients that require it is covered in [docs/oauth.md](docs/oauth.md), and the moving parts in [docs/architecture.md](docs/architecture.md).

## Status

The suite (`pnpm test`) runs against a fake `claude` binary, and CI covers Node 26. The update flow is also tested against real server processes. What has **not** been exercised live yet: the systemd and launchd integration on real machines (only unit generation and the command sequence are tested), updates against the live npm registry, an authenticated Claude Code run through cc-mcp, a real Raspberry Pi behind a live Cloudflare Tunnel, and any particular MCP client (including Hark). If you hit a problem in one of those, please open an issue.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), never in a public issue or pull request.

## License

[MIT](LICENSE) © Arav Jain
