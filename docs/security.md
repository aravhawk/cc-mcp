# Security and threat model

cc-mcp is meant to sit behind a public hostname (for example a Cloudflare Tunnel) so that a cloud assistant can reach a machine you own. Anyone on the internet can therefore send it packets. This document states what it defends, against whom, how, and what remains your responsibility.

## Assets

1. **Your Claude subscription and host.** A task is Claude Code running as your OS user. Whoever can start tasks can spend your quota and use whatever tools tasks are given.
2. **Task contents.** Prompts, transcripts and results can be private.
3. **Credentials.** Bearer tokens, OAuth tokens and Claude Code's own credentials (`~/.claude` or `CLAUDE_CODE_OAUTH_TOKEN`).
4. **Availability.** A Pi has little headroom; a flood or a long queue starves you.

## Actors and trust

| Actor | Trust |
| --- | --- |
| Operator (you, with a shell) | Fully trusted. Creates tokens, approves OAuth pairings, edits configuration. |
| Client holding a valid token | Trusted to use the exposed tools within the configured limits, but not to reach beyond them: no host access, other clients' tasks, or paths outside the allowed roots. |
| Anonymous internet | Untrusted. Can reach `/healthz` and, when OAuth is enabled, the OAuth endpoints; everything else answers 401/404. |
| Web content and files that Claude reads | Untrusted. Prompt injection is possible (see residual risks). |
| Cloudflare | Trusted to terminate TLS and to forward the real client IP in `CF-Connecting-IP`. |

## Trust boundaries

```
Internet ─▶ Cloudflare ─▶ [cloudflared] ─loopback─▶ cc-mcp HTTP ─▶ task manager ─files─▶ runner ─▶ claude
            TLS          outbound only            boundary 1       boundary 2             boundary 3
```

1. **HTTP boundary.** Host/Origin checks, per-IP limits and lockout, bearer or OAuth authentication, body cap.
2. **Authorization boundary.** Every task has an owner (the token label). Tools resolve a task id only for its owner (`CC_MCP_SHARED_TASKS` off), workspaces are resolved against allowed roots, and request values are validated before they reach a process.
3. **Process boundary.** Runners and Claude Code get an allowlisted environment, a fixed set of tools, no MCP servers, and a fixed permission mode (`acceptEdits`).

## Threats and mitigations

| # | Threat | Mitigation | Test |
| --- | --- | --- | --- |
| T1 | Unauthenticated access to tools | Every `/mcp` request needs a valid token; only `/healthz` (returns `{"status":"ok"}`) and, if OAuth is enabled, the OAuth endpoints answer anonymously. Unknown paths return 404. | `auth.test.ts` |
| T2 | Token guessing or brute force | 256-bit random tokens; only SHA-256 hashes stored; every stored hash is compared in constant time with no early exit; malformed tokens are rejected before lookup; 5 failures per IP trigger a lockout of 1, 2, 4, ... minutes up to an hour, during which even a valid token from that IP is refused. | `auth.test.ts`, `unit.test.ts` |
| T3 | Lockout evasion or abuse through header spoofing | `CF-Connecting-IP` is ignored unless `CC_MCP_TRUST_PROXY` is set **and** the TCP peer is loopback. Invalid values fall back to the peer address. | `auth.test.ts` |
| T4 | Stolen, leaked or retired token | Per-client tokens, optional expiry, `token revoke`, `token rotate` with optional grace. Revoked and expired tokens are rejected and logged. | `auth.test.ts` |
| T5 | Token or secret disclosure through logs and errors | Tokens never appear in the audit log (labels and ids only); all log lines, errors and captured stderr pass through a redactor for token formats, `Bearer` values, OAuth fields and known env secrets; unexpected errors become "internal error". | `auth.test.ts`, `unit.test.ts`, `research.test.ts` |
| T6 | DNS rebinding or cross-site requests from a browser | Host allowlist (421), Origin allowlist (403, no CORS headers are ever sent), tokens only in the `Authorization` header. | `auth.test.ts` |
| T7 | Oversized or slow requests | 1 MiB body cap (413, checked on `Content-Length` and while streaming), request and header timeouts, limited header size, per-IP and per-token rate limits, bounded in-memory state. | `auth.test.ts`, `unit.test.ts` |
| T8 | Resource exhaustion through tasks | `CC_MCP_MAX_CONCURRENT` (default 2) and a bounded queue (default 20), per-run `max_minutes`, optional budget, bounded prompt size and pending messages. | `runner.test.ts` |
| T9 | Path traversal or symlink escape to other directories | Path tasks are off unless `CC_MCP_ALLOWED_ROOTS` is set; paths must be absolute and, after resolving symlinks, inside a root. Research tasks run in a directory cc-mcp creates. Task ids are validated before they touch the filesystem. | `unit.test.ts`, `runner.test.ts` |
| T10 | SSRF or argument injection through `repo_url` | Off until `CC_MCP_REPO_URL_HOSTS` is set. When on: https only, no credentials, port, query or fragment, host allowlist, strict `owner/repo` path, and `git clone` is run with the https protocol only and without a shell. | `unit.test.ts` |
| T11 | Argument or command injection into `claude` | Child processes are started with an argument array (no shell). The model is validated against a pattern and allowlist; effort and numbers are enums or bounded numbers; the prompt travels on stdin. | `unit.test.ts`, `research.test.ts` |
| T12 | Escalating Claude's capabilities | `--tools` limits the tools that exist, `--allowedTools` pre-approves them, no `Bash` by default, the permission mode is fixed to `acceptEdits` and not configurable, `--dangerously-skip-permissions` is never used, tasks run with `--strict-mcp-config`. | `research.test.ts`, `unit.test.ts` |
| T13 | Leaking server secrets to tasks | The child environment is an allowlist; `CC_MCP_*` and `ANTHROPIC_API_KEY` are never passed unless named in `CC_MCP_PASS_ENV`. | `runner.test.ts` |
| T14 | One client reading another's tasks | Ownership checks on every task tool; other owners get "task not found". | `research.test.ts` |
| T15 | OAuth abuse (open registration, code interception, token replay, phishing) | Off by default. PKCE S256 required; exact redirect URI match; https or localhost redirects only; single-use 60-second codes; rotating refresh tokens with reuse detection that revokes the grant; consent only through `cc-mcp pair` on the host; capped clients and pending requests; the pairing page has a strict CSP, no framing and escapes all client-supplied text. | `oauth.test.ts` |
| T16 | Lost audit trail | Append-only JSONL (`audit.log`, 0600, size-rotated) records auth failures, lockouts, rate limiting, host/origin rejections, task start/cancel/message/update, token and OAuth events with token ids and labels. | `auth.test.ts` |
| T17 | State tampering through concurrent writers | Auth and task state files are written atomically under a cross-process lock; secrets files are mode 0600 in directories created 0700. | `auth.test.ts` |
| T18 | Malicious or tampered update | Updates are staged beside the running version and verified before anything switches: npm releases need a provenance attestation for the exact package, version and tarball built from this repository's publish workflow, a matching registry hash and passing `npm audit signatures`; git releases come from your own origin over TLS with a frozen pnpm lockfile. Installs run with `--ignore-scripts`. A release that fails to start is rolled back. `CC_MCP_AUTO_UPDATE=false` turns it off and `CC_MCP_PIN_VERSION` freezes the version. | `update.test.ts`, `update-e2e.test.ts` |

## Residual risks and limits

- **Prompt injection.** Research tasks read web pages. A malicious page can tell Claude to do things. With the default toolset the worst outcomes are wasted quota, a poisoned result, files written in the task's scratch directory, and data in that task's own context sent to a URL via WebFetch. Do not put secrets in prompts. Do not add `Bash` to `CC_MCP_RESEARCH_TOOLS` unless you accept that prompt injection can then run commands as your OS user.
- **Same OS user.** cc-mcp does not sandbox tasks. Path restrictions apply to the `path` argument; they do not stop a tool-enabled Claude from reading files your user can read through Claude Code's own tools. `Read` and `Glob` in research mode are limited by Claude Code's working-directory rules, not by cc-mcp. If that is not enough, run cc-mcp under a dedicated unprivileged user or in a container.
- **User-level Claude settings.** Claude Code still reads your user settings and `CLAUDE.md` (hooks, memory, permissions). Keep those tidy on a shared box, or give cc-mcp its own `CLAUDE_CONFIG_DIR`.
- **A token is a bearer secret.** Anyone who has it can use it until it is revoked or expires. Prefer expiry (`--expires 90d`) and rotate.
- **Logical, not cryptographic, isolation between clients.** Tokens separate task visibility by label. They are not separate security domains.
- **Lockout can be used against you** if `CC_MCP_TRUST_PROXY` is missing behind a tunnel: all traffic then shares the address 127.0.0.1, so five bad guesses lock out your own client. `cc-mcp doctor` and the server log both warn about this.
- **In-memory limiter state** resets when the server restarts. Cloudflare rate limiting rules complement it.
- **Auto-update is trust in the publisher.** Verification proves a release came from this repository's workflow (npm) or your origin (git), not that the code is good. Anyone who can push to the repository or its release workflow can ship code your Pi will run as your user. Pin a version or turn updates off if that is not acceptable. Git installs get no provenance check; see [updates.md](updates.md).
- **No built-in TLS.** cc-mcp speaks plain HTTP on loopback and relies on the tunnel (or a reverse proxy) for TLS. Do not bind it to a public interface.
- **Subscription terms.** Check Anthropic's current terms for automated or remote use of your plan; cc-mcp does not enforce them.

## Operator checklist

- [ ] `CC_MCP_HOST` is `127.0.0.1`; cloudflared's ingress targets `http://127.0.0.1:<port>` only.
- [ ] `CC_MCP_PUBLIC_URL` and `CC_MCP_TRUST_PROXY=true` are set; `cc-mcp doctor` shows no warnings you did not choose.
- [ ] One token per client, with an expiry; old tokens revoked.
- [ ] `CC_MCP_ALLOWED_ROOTS` unset, or pointing at specific project directories (never `/` or your home directory).
- [ ] `CC_MCP_REPO_URL_HOSTS` empty and `CC_MCP_OAUTH` off unless you need them.
- [ ] The service was installed with `cc-mcp service install` (it sets `KillMode=process` so task runners survive restarts) and `cc-mcp doctor` shows the service, linger and auto-update lines as expected.
- [ ] `CC_MCP_AUTO_UPDATE` is what you want: on (default) or off, or a pinned `CC_MCP_PIN_VERSION`.
- [ ] The env file is mode 600; the audit log is reviewed occasionally (`jq 'select(.event=="auth_failure")' ~/cc-mcp/data/audit.log`).
