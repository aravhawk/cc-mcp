# Contributing

Bug reports, fixes and small features are welcome. For anything larger, open an issue first so we can agree on the shape. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

Do not report vulnerabilities in an issue or pull request. Follow [SECURITY.md](SECURITY.md).

## Setup

You need Node 26+ (CI runs Node 26) and [pnpm](https://pnpm.io), pinned by `packageManager` in `package.json`. Node 25 and later no longer ship corepack, so install pnpm with npm:

```sh
npm i -g pnpm@11.29.2
git clone https://github.com/aravhawk/cc-mcp.git && cd cc-mcp
pnpm install --frozen-lockfile
```

## Checks

| Command | What it runs |
| --- | --- |
| `pnpm typecheck` | `tsc` over `src/` and `tests/`, no output. |
| `pnpm lint` | ESLint. |
| `pnpm test` | Builds `dist/`, then runs Vitest against a fake `claude` binary. |
| `pnpm build` | Compiles `src/` to `dist/`. |
| `pnpm check` | All of the above. Run it before opening a pull request. |

One file: `pnpm test tests/unit.test.ts`.

CI also runs `pnpm pack --dry-run`, `node dist/cli.js --version` and `pnpm audit --audit-level moderate`.

Maintainers: releases are described in [docs/RELEASING.md](docs/RELEASING.md).

## Ground rules

- **Tests never call the real Claude Code CLI.** `tests/fixtures/fake-claude.mjs` emulates its stream-json output. If you change the flags cc-mcp passes, check them against `claude --help` for the version you target. The prompt stays on stdin.
- **Deny by default.** A new capability is opt-in through a `CC_MCP_*` variable and is documented in [docs/configuration.md](docs/configuration.md) and [docs/security.md](docs/security.md). Prefer no new option over a new option.
- **Security-sensitive changes** (auth, workspace resolution, the child environment) need a test for the failure path as well as the happy path.
- **Never log or return a credential.** Route user-visible errors through `safeError` and log lines through the redactor. Build secret-shaped strings in tests at runtime instead of committing literals, because secret scanners read the diff.
- **Service and update code is tested without touching your machine.** Backends take an injected `exec`, and `tests/update-e2e.test.ts` drives real server processes. Do not add a test that calls `systemctl`, `launchctl` or the npm registry.
- Keep modules small and comments for the *why*. The layout is described in [docs/architecture.md](docs/architecture.md).

## Pull requests

Commits follow the existing style (`feat:`, `fix:`, `docs:`, `test:`). Describe the behaviour change in the pull request, and update [CHANGELOG.md](CHANGELOG.md) for anything a user would notice.
