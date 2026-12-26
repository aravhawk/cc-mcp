import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AuditLog } from './audit.js';
import { AuthStore } from './auth/store.js';
import type { Config } from './config.js';
import { createApp } from './http/server.js';
import { createLogger, type Logger } from './log.js';
import { registerSecret } from './redact.js';
import { serverInfoFile, type ServerInfo } from './service/health.js';
import { TaskManager, type ManagerOptions } from './tasks/manager.js';
import { TaskStore } from './tasks/store.js';
import { startAutoUpdate } from './update/auto.js';
import { ensureDir, writeJsonAtomic } from './util/fs.js';
import { version } from './version.js';

export interface Running {
  authStore: AuthStore;
  address: { host: string; port: number };
  stop(): Promise<void>;
}

export async function startServer(config: Config, opts: { manager?: ManagerOptions; log?: Logger } = {}): Promise<Running> {
  for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) registerSecret(process.env[key]);
  await ensureDir(config.dataDir);
  await ensureDir(config.researchDir);

  const log = opts.log ?? createLogger(config.logLevel);
  const audit = new AuditLog(join(config.dataDir, 'audit.log'));
  const authStore = new AuthStore(config.dataDir);
  const manager = new TaskManager(config, new TaskStore(config.dataDir), audit, log, opts.manager);
  const app = createApp({ config, authStore, manager, audit, log });
  let address: Running['address'];
  try {
    await manager.start();
    address = await app.listen();
    const info: ServerInfo = { pid: process.pid, version, startedAt: new Date().toISOString() };
    await writeJsonAtomic(serverInfoFile(config), info);
  } catch (err) {
    manager.stop();
    if (app.server.listening) await app.close(0);
    throw err;
  }
  const updates = startAutoUpdate(config, log);
  log.info('cc-mcp listening', { version, host: address.host, port: address.port, public_url: config.publicUrl ?? null, oauth: config.oauth });

  return {
    authStore,
    address,
    stop: async () => {
      updates?.stop();
      manager.stop();
      await app.close();
      await rm(serverInfoFile(config), { force: true });
    },
  };
}

/**
 * The "serve" command: runs until signalled. On SIGTERM it stops accepting, lets in-flight requests finish (up to 10 s)
 * and exits. Detached task runners are not touched, and the next start re-adopts them.
 */
export async function runServe(config: Config): Promise<void> {
  const log = createLogger(config.logLevel);
  const running = await startServer(config, { log });
  if ((await running.authStore.list()).length === 0 && !config.oauth) {
    log.warn('no bearer tokens exist yet: run "cc-mcp token create --label <client>"');
  }
  if (config.publicUrl && !config.trustProxy) {
    log.warn('CC_MCP_PUBLIC_URL is set but CC_MCP_TRUST_PROXY is not: tunnel traffic will share one IP for rate limiting and lockout. Set CC_MCP_TRUST_PROXY=true behind cloudflared.');
  }
  const shutdown = (signal: string) => {
    log.info('shutting down; running tasks keep going', { signal });
    void running.stop().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 15_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
