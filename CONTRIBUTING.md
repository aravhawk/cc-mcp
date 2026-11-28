# Contributing

```sh
npm ci
npm run lint
npm run typecheck
npm test        # builds dist/ first, then runs vitest against a fake claude binary
```

The test suite never calls the real Claude Code CLI: `tests/fixtures/fake-claude.mjs` emulates its stream-json output. When you change how cc-mcp invokes `claude`, check the new flags against `claude --help` for the version you target, and keep the prompt on stdin (never in argv).

Guidelines:

- Security-sensitive changes (auth, workspace resolution, child environment) need a test for the failure path, not just the happy path.
- Defaults stay deny-by-default. New capabilities are opt-in through a `CC_MCP_*` variable and are documented in `docs/configuration.md` and `docs/security.md`.
- Never log or return a credential. Route anything user-visible through `safeError` / `redact`.
