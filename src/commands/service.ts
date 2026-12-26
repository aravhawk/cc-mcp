import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, parseConfig, type Config } from '../config.js';
import { envFilePath } from '../envfile.js';
import { UserError } from '../errors.js';
import type { ServiceBackend, ServiceStatus } from '../service/backend.js';
import { isHealthy, serverInfoFile, waitHealthy, type ServerInfo } from '../service/health.js';
import { systemBackend, systemExec } from '../service/system.js';
import { appPaths, detectInstall, packageRoot, pointCurrent, updateState } from '../update/install.js';
import { readJson } from '../util/fs.js';

export interface InstalledService {
  definition: string;
  notes: string[];
  healthy: boolean;
}

/**
 * Points app/current at the code running now, writes the unit and starts it. The unit runs app/current, so updates
 * only have to swap that link; the unit itself never changes.
 */
export async function installService(config: Config, backend: ServiceBackend = systemBackend(), healthTimeoutMs = 20_000): Promise<InstalledService> {
  const root = packageRoot();
  if (!existsSync(join(root, 'dist', 'cli.js'))) throw new UserError('dist/cli.js not found: run "pnpm build" in the checkout first');
  const paths = appPaths(config.home);
  const install = await detectInstall(root, systemExec);
  await pointCurrent(paths, root);
  await updateState(paths, (state) => void (state.install = install));

  // The service manager can start the process in a different working directory.
  const extraEnv: Record<string, string> = {};
  if (process.env.CC_MCP_HOME?.trim()) extraEnv.CC_MCP_HOME = config.home;
  if (process.env.CC_MCP_ENV_FILE?.trim()) extraEnv.CC_MCP_ENV_FILE = resolve(envFilePath());
  const { definition, notes } = await backend.install({ node: process.execPath, entry: join(paths.current, 'dist', 'cli.js'), path: process.env.PATH ?? '', extraEnv });
  return { definition, notes, healthy: await waitHealthy(config, { timeoutMs: healthTimeoutMs }) };
}

function formatStatus(status: ServiceStatus, healthy: boolean, info: ServerInfo | undefined): string {
  const row = (label: string, value: string) => `  ${label.padEnd(10)} ${value}`;
  const rows = [
    `cc-mcp service (${status.manager})`,
    row('installed', status.installed ? status.definition : 'no (run: cc-mcp service install)'),
    row('running', status.active ? `yes${status.pid ? `, pid ${status.pid}` : ''}` : 'no'),
    row('boot', status.enabled ? 'starts automatically' : 'does not start automatically'),
  ];
  if (status.linger !== undefined) rows.push(row('linger', status.linger ? 'on (survives logout and reboot)' : 'off (stops at logout; run: sudo loginctl enable-linger $USER)'));
  rows.push(row('health', healthy ? `ok${info ? `, version ${info.version}` : ''}` : 'not answering'));
  return rows.join('\n');
}

export async function serviceCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const { values } = parseArgs({ args: rest, options: { follow: { type: 'boolean', short: 'f' }, lines: { type: 'string', short: 'n' } } });
  const { config, problems } = parseConfig();
  if (sub === 'install' && problems[0]) throw new ConfigError(problems[0].message, problems[0].key);
  const backend = systemBackend();

  switch (sub) {
    case 'install': {
      const result = await installService(config);
      process.stdout.write(`Installed ${result.definition}\n`);
      process.stdout.write(result.healthy ? `Listening on ${config.host}:${config.port}\n` : 'Started, but /healthz is not answering yet: check "cc-mcp service logs".\n');
      for (const note of result.notes) process.stdout.write(`Note: ${note}\n`);
      return;
    }
    case 'uninstall':
      await backend.uninstall();
      process.stdout.write('Service removed. Running tasks and your data were left alone.\n');
      return;
    case 'restart':
      await backend.restart();
      process.stdout.write(`Restarted; ${(await waitHealthy(config, { timeoutMs: 20_000 })) ? 'healthy' : 'not answering yet'}. Running tasks were not interrupted.\n`);
      return;
    case 'status': {
      const status = await backend.status();
      const info = await readJson<ServerInfo>(serverInfoFile(config)).catch(() => undefined);
      process.stdout.write(formatStatus(status, await isHealthy(config), info) + '\n');
      process.exitCode = status.active ? 0 : 3;
      return;
    }
    case 'logs': {
      const lines = Number(values.lines ?? 100);
      if (!Number.isInteger(lines) || lines < 1) throw new UserError(`--lines takes a positive whole number (got "${values.lines}")`);
      process.exitCode = await backend.logs({ lines, follow: values.follow ?? false });
      return;
    }
    default:
      throw new UserError('usage: cc-mcp service <install|uninstall|status|logs|restart>');
  }
}
