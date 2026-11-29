import { userInfo } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../audit.js';
import { AuthStore } from '../auth/store.js';
import { loadConfig } from '../config.js';

/** What the offline subcommands (token, pair) share: config, the auth store, and an audit trail naming the operator. */
export function openContext() {
  const config = loadConfig();
  const audit = new AuditLog(join(config.dataDir, 'audit.log'));
  const actor = { via: 'cli', os_user: userInfo().username };
  return { config, store: new AuthStore(config.dataDir), audit: { log: (event: string, fields: Record<string, unknown> = {}) => audit.log(event, { ...fields, ...actor }) } };
}

export function fail(message: string): never {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}
