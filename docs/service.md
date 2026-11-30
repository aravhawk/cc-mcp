# Running in the background

`cc-mcp service` installs cc-mcp as a user service, so it starts at boot, restarts if it crashes, and needs no terminal open.

| Command | What it does |
| --- | --- |
| `service install` | Writes the unit, enables it, starts it, and waits for `/healthz`. Safe to rerun after moving or upgrading the install. |
| `service status` | Unit state, linger, health and running version. Exits 3 when the service is not running. |
| `service logs [-n 100] [-f]` | journald on Linux, the log file on macOS. |
| `service restart` | Restart and wait until healthy. |
| `service uninstall` | Stop and remove the unit. Data and running tasks are left alone. |

## What gets installed

**Linux (systemd user unit).** `Restart=on-failure` with a 5 s delay, `WantedBy=default.target`, and `KillMode=process`. The last one matters: each task runs in a detached runner, and the default `control-group` mode would kill those runners on every restart. Install also runs `loginctl enable-linger` so the service starts at boot and survives logout; if that needs privileges you do not have, it prints the one `sudo` command to run. The unit needs a systemd user session, so run it from an ssh or console login, not through `su` or `sudo`.

**macOS (launchd agent).** `~/Library/LaunchAgents/io.github.aravhawk.cc-mcp.plist` with `RunAtLoad`, `KeepAlive` on failure and `AbandonProcessGroup` (launchd's `KillMode=process`). Logs go to `~/Library/Logs/cc-mcp/cc-mcp.log`. launchd starts user agents at login, so a Mac that boots unattended needs automatic login.

Both run `<CC_MCP_HOME>/app/current/dist/cli.js serve`, where `current` is a symlink to the code that was installed. The unit never changes; [updates](updates.md) just move the link. The unit captures your `PATH` at install time so it finds the same `claude`, `git` and (for from-source installs) `pnpm` you do.

## Configuration

The service reads `~/.config/cc-mcp/env` (override with `CC_MCP_ENV_FILE`) at start, and so does every `cc-mcp` command, so `doctor` and `token` see what the server sees. Real environment variables win over the file for commands you run, but the service sees only the file and the unit's own `PATH`, so a `CLAUDE_CODE_OAUTH_TOKEN` exported in `~/.profile` does not reach it. `setup` offers to copy it into the file, and `doctor` warns when it is missing there. Keep the file mode 600.

## Shutdown and restarts

On SIGTERM the server stops accepting connections, lets in-flight requests finish for up to 10 s, then exits. Task runners are separate processes and keep going; the next start re-adopts them, and a task whose runner died with the machine is marked `failed` (`runner_lost`) and can be resumed with `send_message`. Before cc-mcp signals a recorded pid it checks that the process's command line still belongs to that task, so a pid reused after a reboot is never killed. A client in the middle of `wait_task` just calls it again.
