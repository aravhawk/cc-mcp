# Configuration

cc-mcp is configured only through environment variables. They can come from the shell, or from `~/.config/cc-mcp/env` (`KEY=value` lines, optionally quoted, `#` comments; override the path with `CC_MCP_ENV_FILE`), which the service and every `cc-mcp` command read. Real environment variables win over the file, but the service only sees the file, so put anything the server needs there (`setup` warns about settings that exist only in your shell). An invalid value stops startup with a message naming the variable. `cc-mcp setup` and `cc-mcp doctor` still run when the config is broken: doctor lists every bad key, and setup offers to fix each one in the env file (or remove the line) before it continues. Run `cc-mcp doctor` after changing anything.

## Network

| Variable | Default | Description |
| --- | --- | --- |
| `CC_MCP_HOST` | `127.0.0.1` | Address to bind, without scheme or port. Keep loopback; cloudflared connects locally. |
| `CC_MCP_PORT` | `8787` | TCP port (`0` picks a free one). `cc-mcp setup` asks for it, suggests a free one and saves it here. |
| `CC_MCP_PUBLIC_URL` | unset | Public address, `cc.example.com` or `https://cc.example.com`. A bare hostname becomes `https://`, paths are dropped, and plain `http://` is only accepted for localhost. Its hostname joins the allowed hosts and it is the OAuth issuer. |
| `CC_MCP_ALLOWED_HOSTS` | loopback names + `PUBLIC_URL` host | Extra accepted `Host` values, comma-separated, no port. Anything else gets 421. |
| `CC_MCP_ALLOWED_ORIGINS` | none | Browser origins allowed to call `/mcp`. Other origins get 403. MCP clients that run server-side send no `Origin`. |
| `CC_MCP_TRUST_PROXY` | `false` | Use `CF-Connecting-IP` as the client address when the TCP peer is loopback. **Set to `true` behind a tunnel**, otherwise all traffic shares one address and lockout hits everyone. |

## Limits

| Variable | Default | Description |
| --- | --- | --- |
| `CC_MCP_MAX_CONCURRENT` | `2` | Tasks running at once (1-32). Each is a Claude Code process; two is sensible on a Pi 5. |
| `CC_MCP_MAX_QUEUE` | `20` | Tasks allowed to wait. Further starts are refused. |
| `CC_MCP_DEFAULT_MINUTES` | `30` | Wall-clock limit per run when the client does not set `max_minutes`. |
| `CC_MCP_MAX_MINUTES` | greater of default and `240` | Largest `max_minutes` a client may request. |
| `CC_MCP_MAX_BUDGET_USD` | unset | When set, it is both the default and the ceiling for `max_budget_usd`. |
| `CC_MCP_MAX_WAIT_SECONDS` | `90` | Longest `wait_task` or `ask` block. Keep it under your tunnel's idle timeout (Cloudflare: about 100 s). |
| `CC_MCP_MAX_BODY_BYTES` | `1048576` | Request body cap for `/mcp`. |
| `CC_MCP_RATE_LIMIT_PER_MINUTE` | `300` | Requests per minute per client IP, and separately per token. |
| `CC_MCP_AUTH_MAX_FAILURES` | `5` | Failed authentications from one IP before lockout. Lockout starts at 1 minute and doubles on repeats up to 1 hour. |

## Claude Code

| Variable | Default | Description |
| --- | --- | --- |
| `CC_MCP_CLAUDE_BIN` | `claude` | Path or name of the Claude Code CLI. |
| `CC_MCP_DEFAULT_MODEL` | `opus` | Model when the client does not choose. Must match `CC_MCP_ALLOWED_MODELS`. |
| `CC_MCP_ALLOWED_MODELS` | `opus,sonnet,haiku,claude-*` | Models clients may request. A trailing `*` matches a prefix. |
| `CC_MCP_MAX_EFFORT` | `high` | Highest effort a client may request (`low`, `medium`, `high`, `xhigh`, `max`). Tasks default to `high`, or to this value when it is lower. |
| `CC_MCP_RESEARCH_TOOLS` | `WebSearch,WebFetch,Read,Write,Edit,Glob,Grep` | Tools for tasks without a path. They become both `--tools` (the only tools that exist) and `--allowedTools` (pre-approved). |
| `CC_MCP_REPO_TOOLS` | `Read,Glob,Grep,Edit,Write` | The same for `path` and `repo_url` tasks. Permission patterns such as `Bash(git status *)` work. |
| `CC_MCP_PASS_ENV` | none | Extra environment variable names to pass to tasks. |

Claude Code authenticates however it normally does: a prior `claude auth login` (credentials in `~/.claude`) or `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`.

Tasks always run with `--permission-mode acceptEdits` and `--strict-mcp-config` (no MCP servers). Those are not configurable.

### Environment passed to tasks

Runners and Claude Code get a minimal environment: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, `TERM`, `XDG_*`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, the usual proxy variables and `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`. Nothing starting with `CC_MCP_` is passed. `ANTHROPIC_API_KEY` is not passed either, because it would bill the API instead of your subscription; name it in `CC_MCP_PASS_ENV` to opt in.

## Workspaces and access

| Variable | Default | Description |
| --- | --- | --- |
| `CC_MCP_HOME` | `~/cc-mcp` | Base directory: `data/` holds tasks, auth state and the audit log; `research/` holds scratch directories for tasks without a path. |
| `CC_MCP_ALLOWED_ROOTS` | none | Comma-separated absolute directories that `path` tasks may use. Empty disables them. Never use `/` or your home directory. |
| `CC_MCP_REPO_URL_HOSTS` | none | Hosts `repo_url` may clone from (https only, no credentials). Empty disables `repo_url`. |
| `CC_MCP_SHARED_TASKS` | `false` | Let every token see every task. |
| `CC_MCP_OAUTH` | `false` | Enable the OAuth 2.1 endpoints. Requires `CC_MCP_PUBLIC_URL`. See [oauth.md](oauth.md). |
| `CC_MCP_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent`. JSON lines on stderr, credentials redacted. |

## Updates

| Variable | Default | Description |
| --- | --- | --- |
| `CC_MCP_AUTO_UPDATE` | `true` | Under the service, check for a verified release at start and daily. `false` disables the background checks. See [updates.md](updates.md). |
| `CC_MCP_PIN_VERSION` | unset | Stay on exactly this version (`1.2.3`). |
