# Releasing

cc-mcp publishes to npm as `@aravhawk/cc-mcp` (a scoped package; the command it installs is still `cc-mcp`) from GitHub Actions with npm trusted publishing over OIDC. There is no `NPM_TOKEN` secret. The trusted publisher on npm is bound to the file name `.github/workflows/publish.yml`, so that file must keep its name. The updater checks the same name in the provenance attestation.

## 1. One-time bootstrap

npm cannot create a new package through OIDC, so the first publish is by hand. You need npm 11.15 or newer and 2FA on your npm account.

```sh
# in an empty directory, with a package.json that has only name "@aravhawk/cc-mcp" and version "0.0.0"
npm publish --access public
npm trust github @aravhawk/cc-mcp --file publish.yml --repo aravhawk/cc-mcp --allow-publish
npm deprecate @aravhawk/cc-mcp@0.0.0 "placeholder"
```

Current npm requires `--allow-publish` on `npm trust`; without it the trust relationship cannot publish. This publishes nothing from the repository. After it, only the workflow can publish.

## 2. Every release after that

```sh
pnpm release:patch    # or release:minor, release:major
```

The script runs `pnpm version` (which bumps `package.json` and creates the `vX.Y.Z` tag), pushes the commit and tag, and creates a GitHub release with generated notes. Run it from a clean, up-to-date `main`. Creating a GitHub release for a `vX.Y.Z` tag by hand works too, as long as the tag matches `package.json`.

Publishing the release starts the workflow, which:

1. fails if the release tag does not match the `package.json` version,
2. installs with `pnpm install --frozen-lockfile`,
3. runs `pnpm check` (typecheck, lint, tests, build),
4. runs `pnpm audit --audit-level high`,
5. runs `pnpm publish --no-git-checks --access public`, which publishes with provenance because `publishConfig.provenance` is on.

Running the workflow by hand from the Actions tab (`workflow_dispatch`) does steps 2 to 4 and then `pnpm publish --dry-run`. It publishes nothing and is a safe way to check the pipeline.

Running instances pick up a new release through the updater, which accepts it only with a valid attestation (see [updates](updates.md)). Users who installed from source follow the `vX.Y.Z` tags on their own checkout's origin.
