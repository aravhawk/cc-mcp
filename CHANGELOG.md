# Changelog

## Unreleased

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
