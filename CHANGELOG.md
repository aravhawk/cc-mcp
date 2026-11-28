# Changelog

## 0.1.0 (unreleased)

Initial implementation.

- MCP server over Streamable HTTP (stateless, JSON responses) with tools: start_task, get_task, wait_task, get_events, send_message, cancel_task, list_tasks, search_tasks, update_task, ask.
- Detached per-task runner around claude -p --output-format stream-json; tasks survive a server restart; concurrency cap and FIFO queue.
- Research mode: tasks without a path run in a managed scratch directory.
- Per-client bearer tokens (hashed, 256-bit, optional expiry, rotation) and optional OAuth 2.1 (DCR, PKCE, pairing-code approval from the CLI).
- Per-IP rate limiting, exponential lockout, body size cap, host and origin checks, audit log, secret redaction.
- CLI: serve, token, pair, doctor.
