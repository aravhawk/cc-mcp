# Security policy

cc-mcp is designed to be exposed to the internet behind a tunnel, so security reports are taken seriously.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting for this repository (Security tab, "Report a vulnerability"). Do not open a public issue for anything that could let an unauthenticated caller reach a task, a token or the host. Expect an acknowledgement within a few days.

## Scope

In scope: authentication and authorization bypass, token or secret disclosure (logs, errors, audit log), path or workspace escape, command or argument injection into the Claude Code child process, rate-limit or lockout bypass, request smuggling through the HTTP layer, and OAuth flow flaws (PKCE, redirect URI, code or refresh-token reuse).

Out of scope: vulnerabilities in Claude Code itself, in the MCP SDK, in Cloudflare, or consequences of an operator enabling optional capabilities documented as dangerous (for example adding Bash to CC_MCP_RESEARCH_TOOLS).

## Supported versions

Only the latest release receives fixes while the project is pre-1.0.

See [docs/security.md](docs/security.md) for the threat model and the operator checklist.
