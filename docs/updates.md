# Updates

Under the service, cc-mcp checks for a newer release two minutes after it starts and then every 24 hours. It only installs a release that passes verification, and it undoes the update if the new version does not come up healthy. Running tasks are never interrupted: runners are detached from the server, so swapping and restarting it does not touch them.

```sh
cc-mcp update --check       # running version, latest release, policy, and what would happen
cc-mcp update               # apply the next update now
cc-mcp update --to 1.0.0    # a specific x.y.z version (also how you go back; 1.0.0 is the first stable release)
```

## How an update runs

1. **Stage.** The release is installed into `<CC_MCP_HOME>/app/releases/<version>` beside the running one. Nothing live changes.
2. **Verify** (below). Any failure deletes the stage and leaves the running version alone.
3. **Swap.** `app/current` is repointed with an atomic rename, then the service restarts.
4. **Health check.** Within 60 s `/healthz` must answer and `state/server.json` must report the new version, started after the swap.
5. **Roll back** if it does not: the link goes back to the previous release, the service restarts, and the failed version is recorded so the daily check does not retry it. `doctor` shows the failure until the next successful update.

Only the current and previous releases are kept. A lock keeps two updates from running at once.

## What is verified

| Install | Source | Checks |
| --- | --- | --- |
| npm global | the registry's `latest` | The release must carry a provenance attestation. The installed tarball must match the registry's integrity hash, `npm audit signatures` must pass, and the attestation must name this exact package and version (`pkg:npm/%40aravhawk/cc-mcp@x.y.z`), cover that tarball, and have been built from this repository (the one in `package.json`) by `.github/workflows/publish.yml`. Installed with `--ignore-scripts`. |
| Git checkout | newest stable `vX.Y.Z` tag on your checkout's `origin` | Shallow clone of the tag, `package.json` must match the tag, dependencies come from `pnpm install --frozen-lockfile` (lockfile hashes), then build. This path needs pnpm on the service's `PATH`; without it the update stops with an error, and `doctor` warns beforehand (install it with `npm i -g pnpm@11.29.0`; Node 26 has no corepack). There is no provenance equivalent for git, so trust rests on your origin and TLS; tags are not required to be signed. |

Only plain `x.y.z` versions count (no prereleases). An install that is neither of these (a copied directory, say) cannot update itself, and `doctor` says so.

## Opting out and pinning

| Variable | Effect |
| --- | --- |
| `CC_MCP_AUTO_UPDATE=false` | No background checks. `cc-mcp update` still works by hand. |
| `CC_MCP_PIN_VERSION=1.2.3` | Converge on exactly that version and stay there, even if it is older than the one running. |

## Limits

- Updates move the code the **service** runs. The `cc-mcp` command on your PATH is whatever you installed; `service status` shows the running version.
- The npm path has not run against the real registry yet. It is tested with a stubbed registry and a real server process.
- npm installs resolve the release's dependencies within its `package.json` ranges at install time; only cc-mcp's own tarball is tied to provenance. Git installs use the tag's lockfile.
- If a new release changes how task files are stored, old runners keep running their old code against them. Releases that do that will say so in the changelog.
