# Security policy

cc-mcp is meant to be exposed to the internet behind a tunnel, so reports are taken seriously.

## Reporting a vulnerability

Report privately, through either of these:

- GitHub Private Vulnerability Reporting: <https://github.com/aravhawk/cc-mcp/security/advisories/new>
- Email: <security@aravjain.dev>

**Never report a security vulnerability in a public GitHub issue or a public pull request.** That includes anything that lets an unauthenticated caller reach a task, a token or the host.

Say which version you run (`cc-mcp --version`), how to reproduce it and what an attacker gets. Leave real tokens out of the report. Expect a first reply within a few days.

## Scope

In scope: authentication or authorization bypass, token or secret disclosure (logs, errors, audit log), path or workspace escape, argument or command injection into the Claude Code child process, rate-limit or lockout bypass, HTTP request smuggling, and OAuth flaws (PKCE, redirect URIs, code or refresh-token reuse).

Out of scope: bugs in Claude Code, the MCP SDK or Cloudflare, and the consequences of an operator enabling something documented as dangerous, such as adding `Bash` to `CC_MCP_RESEARCH_TOOLS`.

## Supported versions

The latest release.

The threat model and an operator checklist are in [docs/security.md](docs/security.md).
