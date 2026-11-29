import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import { appPaths } from './install.js';

const FIRST_CHECK_MS = 2 * 60_000;
const INTERVAL_MS = 24 * 3_600_000;

/**
 * Under the service, check for a release shortly after start and then daily. The check runs as a separate detached
 * process: it is the one that restarts the service, so it must not be a child that dies with it.
 */
export function startAutoUpdate(config: Config, log: Logger): { stop(): void } | undefined {
  if (!config.autoUpdate || process.env.CC_MCP_SERVICE !== '1') return undefined;
  const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
  const paths = appPaths(config.home);

  const check = () => {
    try {
      mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
      const fd = openSync(paths.log, 'a', 0o600);
      const child = spawn(process.execPath, [cli, 'update', '--auto'], { detached: true, stdio: ['ignore', fd, fd], env: process.env });
      child.on('error', (err) => log.warn('update check could not start', { error: err.message }));
      child.unref();
      closeSync(fd);
    } catch (err) {
      log.warn('update check could not start', { error: (err as Error).message });
    }
  };

  const first = setTimeout(check, FIRST_CHECK_MS);
  const daily = setInterval(check, INTERVAL_MS);
  first.unref();
  daily.unref();
  return { stop: () => (clearTimeout(first), clearInterval(daily)) };
}
