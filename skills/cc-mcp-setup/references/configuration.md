# cc-mcp configuration

Environment variables only, from the shell or `~/.config/cc-mcp/env` (`KEY=value` lines, `#` comments; path override `CC_MCP_ENV_FILE`). The service reads only the file. Invalid values stop startup with a message naming the variable. Restart the service after edits: `cc-mcp service restart`.

## Network

| Variable | Default | Notes |
| --- | --- | --- |
| `CC_MCP_HOST` | `127.0.0.1` | Keep loopback. |
| `CC_MCP_PORT` | `8787` | `0` picks a free port. |
| `CC_MCP_PUBLIC_URL` | unset | `https://cc.example.com`; joins allowed hosts; OAuth issuer. |
| `CC_MCP_ALLOWED_HOSTS` | loopback + public URL host | Extra `Host` values; others get 421. |
| `CC_MCP_ALLOWED_ORIGINS` | none | Browser origins allowed on `/mcp`; others get 403. |
| `CC_MCP_TRUST_PROXY` | `false` | Use `CF-Connecting-IP` from loopback peers. `true` behind a tunnel. |

## Limits

| Variable | Default | Notes |
| --- | --- | --- |
| `CC_MCP_MAX_CONCURRENT` | `2` | 1-32 tasks at once. |
| `CC_MCP_MAX_QUEUE` | `20` | Waiting tasks before starts are refused. |
| `CC_MCP_DEFAULT_MINUTES` | `30` | Per-run limit when the client sets none. |
| `CC_MCP_MAX_MINUTES` | greater of default and `240` | Ceiling for `max_minutes`. |
| `CC_MCP_MAX_BUDGET_USD` | unset | Default and ceiling for `max_budget_usd`. |
| `CC_MCP_MAX_WAIT_SECONDS` | `90` | Longest `wait_task`/`ask` block; keep under the tunnel idle timeout. |
| `CC_MCP_MAX_BODY_BYTES` | `1048576` | Request body cap. |
| `CC_MCP_RATE_LIMIT_PER_MINUTE` | `300` | Per client IP and per token. |
| `CC_MCP_AUTH_MAX_FAILURES` | `5` | Failures per IP before lockout (1 min, doubling to 1 h). |

## Claude Code

| Variable | Default | Notes |
| --- | --- | --- |
| `CC_MCP_CLAUDE_BIN` | `claude` | Path or name of the CLI. |
| `CC_MCP_DEFAULT_MODEL` | `opus` | Must match `CC_MCP_ALLOWED_MODELS`. |
| `CC_MCP_ALLOWED_MODELS` | `opus,sonnet,haiku,claude-*` | Trailing `*` matches a prefix. |
| `CC_MCP_MAX_EFFORT` | `high` | `low`, `medium`, `high`, `xhigh`, `max`. |
| `CC_MCP_RESEARCH_TOOLS` | `WebSearch,WebFetch,Read,Write,Edit,Glob,Grep` | Tools for research tasks (both `--tools` and `--allowedTools`). |
| `CC_MCP_REPO_TOOLS` | `Read,Glob,Grep,Edit,Write` | Same for `path`/`repo_url` tasks; permission patterns like `Bash(git status *)` work. |
| `CC_MCP_PASS_ENV` | none | Extra variable names passed to tasks. |

Tasks always run with `--permission-mode acceptEdits` and `--strict-mcp-config` (no MCP servers). Tasks get a minimal environment: nothing starting with `CC_MCP_`, and no `ANTHROPIC_API_KEY` unless named in `CC_MCP_PASS_ENV`. `CLAUDE_CODE_OAUTH_TOKEN` is passed.

## Workspaces and access

| Variable | Default | Notes |
| --- | --- | --- |
| `CC_MCP_HOME` | `~/cc-mcp` | `data/` (tasks, auth, `audit.log`), `research/` (scratch dirs). |
| `CC_MCP_ALLOWED_ROOTS` | none | Absolute dirs `path` tasks may use. Empty disables `path`. |
| `CC_MCP_REPO_URL_HOSTS` | none | Hosts `repo_url` may clone from. Empty disables `repo_url`. |
| `CC_MCP_SHARED_TASKS` | `false` | Every token sees every task. |
| `CC_MCP_OAUTH` | `false` | OAuth 2.1 endpoints; needs `CC_MCP_PUBLIC_URL`. |
| `CC_MCP_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent`. |

## Updates

| Variable | Default | Notes |
| --- | --- | --- |
| `CC_MCP_AUTO_UPDATE` | `true` | Background checks under the service. |
| `CC_MCP_PIN_VERSION` | unset | Stay on exactly this `x.y.z`. |
