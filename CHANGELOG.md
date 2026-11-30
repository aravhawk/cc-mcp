# Changelog

## Unreleased

- `cc-mcp setup` asks which port to listen on. It suggests 8787, or the next free port when that is taken, and Enter accepts it. A typed port is checked for range and for being in use, and asked again when bad; `--port <n>` skips the question. The choice is saved as `CC_MCP_PORT` (a non-default port always, the default only if the file already names one), and the service, `doctor` and the tunnel instructions all read it. Without a terminal, setup moves off a taken default instead of failing at start. The port your own running service holds is not counted as taken.
- Fix: after a reboot, reaping or cancelling a task whose runner died could SIGKILL whatever process had inherited its recorded pid. Pids are now checked against the task before any signal.
- Fix: `cc-mcp update --to` took any string, so a value like `../../data` deleted a directory outside `app/releases`. Versions must be `x.y.z`.
- Fix: an npm global install under a home directory that is itself a git checkout (dotfiles) was treated as a git install of the dotfiles repository.
- Fix: setup skipped writing settings that were already exported in the shell, and a `CLAUDE_CODE_OAUTH_TOKEN` kept in `~/.profile` never reached the service. Setup now writes to the file regardless, offers to save the token, and names other shell-only settings; `doctor` warns too. `setup --yes --public-url` replaces a bad saved address instead of stopping, and expired tokens no longer count as existing ones.
- Fix: numeric settings that must be whole numbers (port, concurrency, minutes) rejected fractions only when a task started; `CC_MCP_DEFAULT_MODEL` outside `CC_MCP_ALLOWED_MODELS` failed every task; `CC_MCP_HOST` with a scheme failed at bind. All are now reported by name at load.
- Fix: the env file reader kept the quotes of a quoted value followed by a comment, and values with spaces or ` #` were written unquoted. Writes are atomic.
- A turn that hits a Claude subscription limit reports `stop_reason: "usage_limit"` with the reset time and how to resume. Detection reads Claude Code's structured limit fields first and falls back to the message text, including the 5-hour, weekly and per-model wordings ("You've hit your 5-hour limit · resets 10:20pm (America/Chicago)" used to be missed and reported as `api_error`). The task view gains `usage_limit` with the limit, the reset as a UTC timestamp and its timezone.
- Smaller fixes: a cancel that lands before the runner starts is honoured; malformed OAuth Basic credentials return `invalid_client` instead of a 500; launchd install retries `bootstrap` while the old job is still being removed; `service logs -n` validates its argument; a concurrent update says so; a failed rollback says the previous version is not answering either; setup shows warnings as warnings.
- Fix: a bad value in the env file (for example a hostname typed without `https://`) could lock `cc-mcp setup` out of fixing it. `CC_MCP_PUBLIC_URL` now accepts a bare hostname and normalises it; setup validates every answer before writing and re-prompts; `setup` and `doctor` load a broken config leniently, name each bad key, and setup offers to fix it in place. Origin and host lists are checked the same way.
- `cc-mcp service install|uninstall|status|logs|restart`: a systemd user unit (linger handled) or a launchd agent that restarts on failure, starts at boot and leaves detached task runners running across restarts. The server now drains in-flight requests on SIGTERM.
- Updates: verified (npm provenance, or git tags on your origin), staged beside the running version, swapped atomically, health-checked and rolled back on failure. On by default under the service; `CC_MCP_AUTO_UPDATE=false` and `CC_MCP_PIN_VERSION` control it; `cc-mcp update` runs it by hand.
- `cc-mcp setup`: first-run wizard covering the Claude check, public URL, first token, service and tunnel guidance. `cc-mcp doctor` now reports the service, linger, env file, auto-update and cloudflared.
- Configuration can live in `~/.config/cc-mcp/env`, read by the service and every command.

## 0.1.0 (unreleased)

First version.

- MCP server over Streamable HTTP with ten tools: `start_task`, `get_task`, `wait_task`, `get_events`, `send_message`, `cancel_task`, `list_tasks`, `search_tasks`, `update_task` and `ask`.
- One detached runner per task around `claude -p` with stream-json output. Tasks survive server restarts; a concurrency cap and FIFO queue keep a small machine usable.
- Research mode (no path: managed scratch directory, web and file tools, no shell) and opt-in path, worktree and repo_url workspaces.
- Hashed per-client bearer tokens with expiry and rotation, and opt-in OAuth 2.1 (dynamic registration, PKCE, pairing-code approval with `cc-mcp pair`).
- Per-IP rate limiting and exponential lockout, host and origin checks, body cap, audit log, secret redaction.
- `cc-mcp doctor` checks the host and warns about a tunnel without `CC_MCP_TRUST_PROXY`.
