# Security policy

cc-mcp is meant to be exposed to the internet behind a tunnel, so reports are taken seriously.

## Reporting

Use GitHub's private vulnerability reporting (Security tab, "Report a vulnerability"). Please don't open a public issue for anything that lets an unauthenticated caller reach a task, a token or the host. Expect a first reply within a few days.

## Scope

In scope: authentication or authorization bypass, token or secret disclosure (logs, errors, audit log), path or workspace escape, argument or command injection into the Claude Code child process, rate-limit or lockout bypass, HTTP request smuggling, and OAuth flaws (PKCE, redirect URIs, code or refresh-token reuse).

Out of scope: bugs in Claude Code, the MCP SDK or Cloudflare, and the consequences of an operator enabling something documented as dangerous, such as adding `Bash` to `CC_MCP_RESEARCH_TOOLS`.

## Supported versions

The latest release, while the project is pre-1.0.

The threat model and an operator checklist are in [docs/security.md](docs/security.md).
