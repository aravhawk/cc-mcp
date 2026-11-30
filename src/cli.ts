#!/usr/bin/env node
import { ConfigError, loadConfig } from './config.js';
import { fail } from './commands/context.js';
import { doctorCommand } from './commands/doctor.js';
import { pairCommand } from './commands/pair.js';
import { serviceCommand } from './commands/service.js';
import { setupCommand } from './commands/setup.js';
import { tokenCommand } from './commands/token.js';
import { updateCommand } from './commands/update.js';
import { envFilePath, loadEnvFile } from './envfile.js';
import { safeError } from './redact.js';
import { runServe } from './serve.js';
import { version } from './version.js';

const HELP = `cc-mcp ${version}: run Claude Code tasks from remote MCP clients

Usage:
  cc-mcp serve                          Start the server (default)
  cc-mcp token create --label <name> [--expires 90d]
  cc-mcp token list
  cc-mcp token revoke <id|label>
  cc-mcp token rotate <id|label> [--grace 1h] [--expires 90d]
  cc-mcp pair                           List pending OAuth pairing requests
  cc-mcp pair <CODE> [--deny] [--yes]   Approve or deny an OAuth client
  cc-mcp doctor [--live] [--json]       Check Node, Claude Code, auth, service, updates and exposure
  cc-mcp setup [--public-url <url>] [--port <n>] [--label <name>] [--no-service] [--yes]
                                        First-run wizard: Claude check, token, service, tunnel
  cc-mcp service install|uninstall|status|logs|restart
                                        Run in the background and at boot (systemd or launchd)
  cc-mcp update [--check] [--to <version>]
                                        Update to the latest verified release

Configuration is read from CC_MCP_* environment variables and ~/.config/cc-mcp/env (see docs/configuration.md).
`;

async function main(): Promise<void> {
  loadEnvFile();
  const [command = 'serve', ...args] = process.argv.slice(2);
  switch (command) {
    case 'serve':
      return runServe(loadConfig());
    case 'token':
      return tokenCommand(args);
    case 'pair':
      return pairCommand(args);
    case 'doctor':
      return doctorCommand(args);
    case 'setup':
      return setupCommand(args);
    case 'service':
      return serviceCommand(args);
    case 'update':
      return updateCommand(args);
    case '--version':
    case '-v':
      return void process.stdout.write(version + '\n');
    case '--help':
    case '-h':
    case 'help':
      return void process.stdout.write(HELP);
    default:
      process.stderr.write(HELP);
      process.exit(2);
  }
}

main().catch((err: unknown) =>
  fail(err instanceof ConfigError ? `${err.message}\n  Run "cc-mcp setup" to fix it, or edit ${envFilePath()}.` : safeError(err)),
);
