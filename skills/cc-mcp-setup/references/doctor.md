# cc-mcp doctor checks

`cc-mcp doctor` prints one line per check: `✔` ok, `!` warn, `✖` fail. Exit code 1 if any check fails. Fix fails first, rerun after each fix.

| Check | Status and detail | Fix |
| --- | --- | --- |
| `config` | fail: a `CC_MCP_*` value is invalid (one line per bad key) | `cc-mcp setup` (offers to fix or remove each line), or edit `~/.config/cc-mcp/env`. |
| `node` | fail: Node older than 26 | Install Node 26+. |
| `claude binary` | fail: `claude --version` failed | Install Claude Code (`npm install -g @anthropic-ai/claude-code`) or set `CC_MCP_CLAUDE_BIN` to its absolute path. |
| `claude binary` | warn: older than 2.1.0 | Update Claude Code. |
| `claude auth` | fail: not authenticated | `claude auth login` as this user, or `claude setup-token` and put `CLAUDE_CODE_OAUTH_TOKEN=...` in the env file. |
| `claude auth` | warn: `CLAUDE_CODE_OAUTH_TOKEN` set in this shell but not in the env file | Add it to the env file (or rerun `cc-mcp setup`), then `cc-mcp service restart`. |
| `ANTHROPIC_API_KEY` | warn: passed to tasks | Usage bills the API key. Remove it from `CC_MCP_PASS_ENV` unless intended. |
| `data dir`, `research dir` | fail: not writable | Fix ownership/permissions of `CC_MCP_HOME` (default `~/cc-mcp`). |
| `bearer tokens` | warn: none yet | `cc-mcp token create --label <client>` (not needed when OAuth is on). |
| `bind address` | warn: not loopback | Set `CC_MCP_HOST=127.0.0.1`; let cloudflared connect locally. |
| `public url` | warn: `CC_MCP_PUBLIC_URL` not set | Fine for local-only use. Behind a tunnel, set it or requests get 421. |
| `trust proxy` | warn: tunnel signals but `CC_MCP_TRUST_PROXY` not true | Set `CC_MCP_TRUST_PROXY=true`, restart. |
| `allowed roots` | warn: too broad (`/` or home) | Narrow `CC_MCP_ALLOWED_ROOTS` to specific project directories. |
| `repo_url` | warn: enabled for hosts | Informational: tasks can clone from those hosts. |
| `env file` | warn: readable by other users | `chmod 600 ~/.config/cc-mcp/env`. |
| `service` | warn: not installed | `cc-mcp service install` (or `cc-mcp setup`). |
| `service` | fail: installed but not running, or `/healthz` not answering | `cc-mcp service logs -n 200`; usually a config error or the port is taken. Fix, then `cc-mcp service restart`. |
| `service` | warn: running without linger | `sudo loginctl enable-linger $USER`. |
| `auto-update` | warn: install cannot update itself | Install via `npm i -g @aravhawk/cc-mcp` or from a git checkout with an `origin`. |
| `auto-update` | warn: source install without pnpm | `npm i -g pnpm@11.29.2` so pnpm is on the service's `PATH`, then `cc-mcp service install`. |
| `auto-update` | warn: a version failed its health check and was rolled back | Read `cc-mcp service logs`; the next release or `cc-mcp update --to <version>` clears it. |
| `cloudflared` | warn: not found | Fine if the tunnel runs on another host; otherwise install cloudflared. |
| `live prompt` (`--live`) | fail: Claude Code did not reply `OK` | The detail shows Claude Code's error: auth, usage limit, or network. |
