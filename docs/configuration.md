# Configuration

cc-mcp is configured only through environment variables, so it works the same under systemd (`EnvironmentFile=`), Docker or a shell. Invalid values stop the server at startup with a message naming the variable. Run `cc-mcp doctor` after changing anything.

## Network and exposure

| Variable | Default | Description |
| --- | --- | --- |
| `CC_MCP_HOST` | `127.0.0.1` | Interface to bind. Keep loopback and let cloudflared connect locally. |
| `CC_MCP_PORT` | `8787` | TCP port (`0` picks a free one). |
| `CC_MCP_PUBLIC_URL` | unset | Public origin, for example `https://cc.example.com`. Its hostname is added to the allowed hosts and it becomes the OAuth issuer. |
| `CC_MCP_ALLOWED_HOSTS` | loopback names + hostname of `PUBLIC_URL` | Extra accepted `Host` header values (comma-separated, no port). Requests with any other host get 421. |
| `CC_MCP_ALLOWED_ORIGINS` | none | Browser origins allowed to call `/mcp`. Requests carrying any other `Origin` get 403. Server-to-server MCP clients send no `Origin`. |
| `CC_MCP_TRUST_PROXY` | `false` | Use `CF-Connecting-IP` as the client address, but only when the TCP peer is loopback. Without it every tunnel request appears to come from 127.0.0.1. |

## Limits and queue

| Variable | Default | Description |
| --- | --- | --- |
| `CC_MCP_MAX_CONCURRENT` | `2` | Tasks running at once (1-32). Each is a Claude Code process; on a Pi 5 two is a sensible ceiling. |
| `CC_MCP_MAX_QUEUE` | `20` | Tasks that may wait; further starts are refused. |
| `CC_MCP_MAX_MINUTES` | `30` | Default wall-clock limit per run. |
| `CC_MCP_MAX_MINUTES_CEILING` | `240` | Largest `max_minutes` a client may request. |
| `CC_MCP_MAX_BUDGET_USD` | unset | When set, the default and the ceiling for `max_budget_usd`. |
| `CC_MCP_MAX_WAIT_SECONDS` | `90` | Longest `wait_task` / `ask` block. Keep it below your tunnel's idle timeout (Cloudflare: 100 s). |
| `CC_MCP_MAX_BODY_BYTES` | `1048576` | Request body cap for `/mcp`. |
| `CC_MCP_REQUEST_TIMEOUT_SECONDS` | `30` | Time allowed to receive a complete request. |
| `CC_MCP_RATE_LIMIT_PER_MINUTE` | `300` | Requests per minute per client IP, and separately per token. |
| `CC_MCP_AUTH_MAX_FAILURES` | `5` | Failed authentications from one IP before a lockout starts. |
| `CC_MCP_LOCKOUT_BASE_SECONDS` | `60` | First lockout length; it doubles on each repeat. |
| `CC_MCP_LOCKOUT_MAX_SECONDS` | `3600` | Lockout cap. |

## Claude Code

| Variable | Default | Description |
| --- | --- | --- |
| `CC_MCP_CLAUDE_BIN` | `claude` | Path or name of the Claude Code CLI. |
| `CC_MCP_DEFAULT_MODEL` | `opus` | Model when the client does not choose. |
| `CC_MCP_ALLOWED_MODELS` | `opus,sonnet,haiku,claude-*` | Models clients may request. A trailing `*` matches a prefix. |
| `CC_MCP_DEFAULT_EFFORT` | `high` | `low`, `medium`, `high`, `xhigh` or `max`. |
| `CC_MCP_MAX_EFFORT` | `high` | Highest effort a client may request. The default cannot exceed it. |
| `CC_MCP_RESEARCH_TOOLS` | `WebSearch,WebFetch,Read,Write,Edit,Glob,Grep` | Tools available to repo-less tasks. Passed as both `--tools` (the only tools that exist) and `--allowedTools` (pre-approved). |
| `CC_MCP_REPO_TOOLS` | `Read,Glob,Grep,Edit,Write` | Same, for path and repo_url tasks. Permission patterns such as `Bash(git status *)` are allowed. |
| `CC_MCP_PERMISSION_MODE` | `acceptEdits` | Claude Code permission mode. `bypassPermissions` is rejected. |
| `CC_MCP_INHERIT_MCP` | `false` | By default tasks run with `--strict-mcp-config` and no MCP servers. Set `true` to let them use the MCP servers configured for the Claude Code user. |
| `CC_MCP_PASS_ENV` | none | Extra environment variable names to pass to tasks (see below). |

Authentication is whatever Claude Code finds: a prior `claude login` (credentials in `~/.claude`) or `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`.

### Environment passed to tasks

Runners and Claude Code get a minimal environment: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, `TERM`, `XDG_*`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and lowercase forms), `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `SSL_CERT_DIR`. Nothing starting with `CC_MCP_` is ever passed. `ANTHROPIC_API_KEY` is not passed either: an API key would bill the API instead of your subscription, so you must name it in `CC_MCP_PASS_ENV` to opt in.

## Directories and host exposure

| Variable | Default | Description |
| --- | --- | --- |
| `CC_MCP_HOME` | `~/cc-mcp` | Base directory. |
| `CC_MCP_DATA_DIR` | `<home>/data` | Tasks, auth state, audit log. |
| `CC_MCP_RESEARCH_DIR` | `<home>/research` | Scratch directories for repo-less tasks. |
| `CC_MCP_ALLOWED_ROOTS` | none | Comma-separated absolute directories path-based tasks may use. Empty disables path tasks. Do not use `/` or your home directory. |
| `CC_MCP_ALLOW_REPO_URL` | `false` | Allow `repo_url` tasks (shallow clone into the data directory). |
| `CC_MCP_REPO_URL_HOSTS` | `github.com` | Hosts `repo_url` may point at (https only, no credentials). |
| `CC_MCP_SHARED_TASKS` | `false` | Let every token see every task. |

## Authentication

| Variable | Default | Description |
| --- | --- | --- |
| `CC_MCP_OAUTH` | `false` | Enable the OAuth 2.1 endpoints (needs `CC_MCP_PUBLIC_URL`). |

Bearer tokens are managed with `cc-mcp token` and stored in `<data dir>/state/auth.json` (mode 0600, hashes only).

## Logging

| Variable | Default | Description |
| --- | --- | --- |
| `CC_MCP_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent`. Logs are JSON lines on stderr with credentials redacted. |
