# Changelog

## 1.0.2 (2026-12-26)

- Resuming a task after a runner disappears, fails to start or is cancelled no longer replays stale messages or fails because the old inbox is full. The transcript records how many messages were dropped.
- Fixed a scheduler race that could leave a task stuck in `queued` until the server restarted if `send_message` resumed it during a status check.

## 1.0.1 (2026-12-26)

- **Node.js 26 or later is now required.** Upgrade Node.js before updating cc-mcp.
- Fixed races that could exceed task and queue limits. Cancellation and timeouts now cover repository setup and child processes.
- Recovered interrupted transcript writes and fixed `get_events` tail mode so clients can resume with `next_after`.
- Protected the active release during updates, cleaned up failed server starts and preserved service definitions when uninstall could not stop the service.
- Fixed worktree subdirectories, service configuration paths, fractional task budgets and usage-limit reset times across daylight saving changes.
- Updated `cross-spawn`, `hono` and `minimatch` for security fixes.

## 1.0.0

First release.

- MCP server over Streamable HTTP with ten tools: `start_task`, `get_task`, `wait_task`, `get_events`, `send_message`, `cancel_task`, `list_tasks`, `search_tasks`, `update_task` and `ask`.
- One detached runner per task around `claude -p` with stream-json output. Tasks survive server restarts; a concurrency cap and FIFO queue keep a small machine usable. A cancel that lands before the runner starts is honoured.
- Research mode (no path: managed scratch directory, web and file tools, no shell) and opt-in path, worktree and repo_url workspaces.
- A turn that hits a Claude subscription limit reports `stop_reason: "usage_limit"` with the reset time and how to resume. Detection reads Claude Code's structured limit fields first and falls back to the message text, including the 5-hour, weekly and per-model wordings. The task view carries `usage_limit` with the limit, the reset as a UTC timestamp and its timezone.
- Hashed per-client bearer tokens with expiry and rotation, and opt-in OAuth 2.1 (dynamic registration, PKCE, pairing-code approval with `cc-mcp pair`). Malformed OAuth Basic credentials return `invalid_client`.
- Per-IP rate limiting and exponential lockout, host and origin checks, body cap, audit log, secret redaction. Reaping or cancelling a task whose runner died checks the recorded pid against the task before any signal.
- `cc-mcp setup`: first-run wizard covering the Claude check, public URL, port, first token, service and tunnel guidance. It asks which port to listen on, suggesting 8787 or the next free port (Enter accepts it; `--port <n>` skips the question), and the service, `doctor` and the tunnel instructions use the chosen port. Every answer is validated before anything is written, and a bad value in the env file is named and fixed in place instead of locking setup out. A `CLAUDE_CODE_OAUTH_TOKEN` that only your shell has is offered for the env file.
- Configuration through environment variables or `~/.config/cc-mcp/env`, read by the service and every command. Numeric settings, `CC_MCP_DEFAULT_MODEL`, `CC_MCP_HOST` and the origin and host lists are validated at load and reported by name.
- `cc-mcp service install|uninstall|status|logs|restart`: a systemd user unit (linger handled) or a launchd agent that restarts on failure, starts at boot and leaves detached task runners running across restarts. The server drains in-flight requests on SIGTERM.
- Updates: verified (npm provenance, or git tags on your origin), staged beside the running version, swapped atomically, health-checked and rolled back on failure. On by default under the service; `CC_MCP_AUTO_UPDATE=false` and `CC_MCP_PIN_VERSION` control it; `cc-mcp update` runs it by hand, and `--to` takes an `x.y.z` version.
- The npm package is `@aravhawk/cc-mcp` (a scoped name, because npm refuses the unscoped one as too similar to an existing package). Install with `npm i -g @aravhawk/cc-mcp`; the command stays `cc-mcp`.
- Releases are published from GitHub Actions (`.github/workflows/publish.yml`) with npm trusted publishing and provenance; the updater only accepts an attestation for this package, version and tarball, built from this repository by that workflow. The project uses pnpm, and from-source installs update with it (a missing pnpm gets a message pointing at `corepack enable`). See docs/RELEASING.md.
- Agent skills for skills.sh (`npx skills add aravhawk/cc-mcp`): `cc-mcp` for delegating tasks and `cc-mcp-setup` for running the server, checked against the code by `pnpm test`.
- `cc-mcp doctor` checks the host, Claude Code, the service, linger, the env file, auto-update, the tunnel setup and `cloudflared`.
