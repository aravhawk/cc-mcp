# Changelog

## 0.1.0 (unreleased)

First version.

- MCP server over Streamable HTTP with ten tools: `start_task`, `get_task`, `wait_task`, `get_events`, `send_message`, `cancel_task`, `list_tasks`, `search_tasks`, `update_task` and `ask`.
- One detached runner per task around `claude -p` with stream-json output. Tasks survive server restarts; a concurrency cap and FIFO queue keep a small machine usable.
- Research mode (no path: managed scratch directory, web and file tools, no shell) and opt-in path, worktree and repo_url workspaces.
- Hashed per-client bearer tokens with expiry and rotation, and opt-in OAuth 2.1 (dynamic registration, PKCE, pairing-code approval with `cc-mcp pair`).
- Per-IP rate limiting and exponential lockout, host and origin checks, body cap, audit log, secret redaction.
- `cc-mcp doctor` checks the host and warns about a tunnel without `CC_MCP_TRUST_PROXY`.
