import { join } from 'node:path';
import type { Config } from '../config.js';
import { readJson, sleep } from '../util/fs.js';

export interface ServerInfo {
  pid: number;
  version: string;
  startedAt: string;
}

export const serverInfoFile = (config: Pick<Config, 'dataDir'>): string => join(config.dataDir, 'state', 'server.json');

export const loopbackUrl = (config: Pick<Config, 'host' | 'port'>): string => {
  const host = ['0.0.0.0', '::', ''].includes(config.host) ? '127.0.0.1' : config.host.includes(':') ? `[${config.host}]` : config.host;
  return `http://${host}:${config.port}`;
};

export async function isHealthy(config: Pick<Config, 'host' | 'port'>): Promise<boolean> {
  try {
    const res = await fetch(`${loopbackUrl(config)}/healthz`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Healthy means answering /healthz and, when a version is given, being that version started after "since". */
export async function waitHealthy(
  config: Pick<Config, 'host' | 'port' | 'dataDir'>,
  opts: { timeoutMs: number; version?: string; since?: number },
): Promise<boolean> {
  const deadline = Date.now() + opts.timeoutMs;
  while (Date.now() < deadline) {
    if (await isHealthy(config)) {
      if (!opts.version) return true;
      const info = await readJson<ServerInfo>(serverInfoFile(config)).catch(() => undefined);
      if (info?.version === opts.version && Date.parse(info.startedAt) >= (opts.since ?? 0)) return true;
    }
    await sleep(1000);
  }
  return false;
}
