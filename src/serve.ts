import { join } from 'node:path';
import { AuditLog } from './audit.js';
import { AuthStore } from './auth/store.js';
import type { Config } from './config.js';
import { createApp, type App } from './http/server.js';
import { createLogger, type Logger } from './log.js';
import { registerSecret } from './redact.js';
import { TaskManager, type ManagerOptions } from './tasks/manager.js';
import { TaskStore } from './tasks/store.js';
import { ensureDir } from './util/fs.js';

export interface Running {
  app: App;
  manager: TaskManager;
  authStore: AuthStore;
  address: { host: string; port: number };
  stop(): Promise<void>;
}

export function stateDir(config: Pick<Config, 'dataDir'>): string {
  return join(config.dataDir, 'state');
}

export function registerEnvSecrets(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) registerSecret(env[key]);
}

export async function startServer(config: Config, opts: { manager?: ManagerOptions; log?: Logger } = {}): Promise<Running> {
  registerEnvSecrets();
  await ensureDir(config.dataDir);
  await ensureDir(config.researchDir);
  const log = opts.log ?? createLogger(config.logLevel);
  const audit = new AuditLog(join(config.dataDir, 'audit.log'));
  const authStore = new AuthStore(stateDir(config));
  const manager = new TaskManager(config, new TaskStore(config.dataDir), audit, log, opts.manager);
  await manager.init();
  const app = createApp({ config, authStore, manager, audit, log });
  const address = await app.listen();
  manager.startScheduler();
  log.info('cc-mcp listening', { host: address.host, port: address.port, public_url: config.publicUrl ?? null, oauth: config.oauth });
  return {
    app,
    manager,
    authStore,
    address,
    stop: async () => {
      manager.stopScheduler();
      await app.close();
    },
  };
}
