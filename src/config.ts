import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export class ConfigError extends Error {}

export interface Config {
  home: string;
  host: string;
  port: number;
  dataDir: string;
  researchDir: string;
  publicUrl?: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  trustProxy: boolean;
  allowedRoots: string[];
  repoUrlHosts: string[];
  maxConcurrent: number;
  maxQueue: number;
  defaultMinutes: number;
  maxMinutes: number;
  maxBudgetUsd?: number;
  maxWaitSeconds: number;
  maxBodyBytes: number;
  rateLimitPerMinute: number;
  authMaxFailures: number;
  defaultModel: string;
  allowedModels: string[];
  maxEffort: Effort;
  claudeBin: string;
  researchTools: string[];
  repoTools: string[];
  passEnv: string[];
  oauth: boolean;
  autoUpdate: boolean;
  pinVersion?: string;
  sharedTasks: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent';
}

type Env = Record<string, string | undefined>;

function expandHome(p: string): string {
  if (p === '~') return homedir();
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

export function loadConfig(env: Env = process.env): Config {
  const raw = (key: string): string | undefined => env[`CC_MCP_${key}`]?.trim() || undefined;
  const list = (key: string, fallback: string[] = []): string[] =>
    raw(key)?.split(',').map((s) => s.trim()).filter(Boolean) ?? fallback;
  const bool = (key: string, fallback = false): boolean => {
    const value = raw(key)?.toLowerCase();
    if (value === undefined) return fallback;
    if (['1', 'true', 'yes', 'on'].includes(value)) return true;
    if (['0', 'false', 'no', 'off'].includes(value)) return false;
    throw new ConfigError(`CC_MCP_${key} must be true or false`);
  };
  const num = (key: string, fallback: number, min: number, max: number): number => {
    const value = raw(key);
    if (value === undefined) return fallback;
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) throw new ConfigError(`CC_MCP_${key} must be a number between ${min} and ${max}`);
    return n;
  };

  const home = resolve(expandHome(raw('HOME') ?? join(homedir(), 'cc-mcp')));

  let publicUrl = raw('PUBLIC_URL');
  if (publicUrl) {
    try {
      const url = new URL(publicUrl);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('unsupported protocol');
      publicUrl = url.origin;
    } catch {
      throw new ConfigError('CC_MCP_PUBLIC_URL must be an absolute URL such as https://cc.example.com');
    }
  }
  const oauth = bool('OAUTH');
  if (oauth && !publicUrl) throw new ConfigError('CC_MCP_OAUTH=true requires CC_MCP_PUBLIC_URL (the issuer URL clients will see)');

  const allowedHosts = ['localhost', '127.0.0.1', '::1', ...(publicUrl ? [new URL(publicUrl).hostname] : []), ...list('ALLOWED_HOSTS')];

  const allowedRoots = list('ALLOWED_ROOTS').map((p) => {
    const expanded = expandHome(p);
    if (!isAbsolute(expanded)) throw new ConfigError(`CC_MCP_ALLOWED_ROOTS entries must be absolute paths: ${p}`);
    return resolve(expanded);
  });

  const effortOf = (key: string, fallback: Effort): Effort => {
    const value = raw(key) ?? fallback;
    if (!(EFFORTS as readonly string[]).includes(value)) throw new ConfigError(`CC_MCP_${key} must be one of: ${EFFORTS.join(', ')}`);
    return value as Effort;
  };

  const defaultMinutes = num('DEFAULT_MINUTES', 30, 1, 10_080);
  const maxMinutes = num('MAX_MINUTES', Math.max(defaultMinutes, 240), 1, 10_080);
  if (defaultMinutes > maxMinutes) throw new ConfigError('CC_MCP_DEFAULT_MINUTES cannot exceed CC_MCP_MAX_MINUTES');

  const pinVersion = raw('PIN_VERSION')?.replace(/^v/, '');
  if (pinVersion && !/^\d+\.\d+\.\d+$/.test(pinVersion)) throw new ConfigError('CC_MCP_PIN_VERSION must look like 1.2.3');

  const logLevel = raw('LOG_LEVEL') ?? 'info';
  if (!['debug', 'info', 'warn', 'error', 'silent'].includes(logLevel)) throw new ConfigError('CC_MCP_LOG_LEVEL must be debug, info, warn, error or silent');

  return {
    home,
    host: raw('HOST') ?? '127.0.0.1',
    port: num('PORT', 8787, 0, 65535),
    dataDir: join(home, 'data'),
    researchDir: join(home, 'research'),
    publicUrl,
    allowedHosts: [...new Set(allowedHosts.map((h) => h.toLowerCase().replace(/^\[|\]$/g, '')))],
    allowedOrigins: list('ALLOWED_ORIGINS'),
    trustProxy: bool('TRUST_PROXY'),
    allowedRoots,
    repoUrlHosts: list('REPO_URL_HOSTS').map((h) => h.toLowerCase()),
    maxConcurrent: num('MAX_CONCURRENT', 2, 1, 32),
    maxQueue: num('MAX_QUEUE', 20, 0, 1000),
    defaultMinutes,
    maxMinutes,
    maxBudgetUsd: raw('MAX_BUDGET_USD') === undefined ? undefined : num('MAX_BUDGET_USD', 0, 0.01, 100_000),
    maxWaitSeconds: num('MAX_WAIT_SECONDS', 90, 1, 600),
    maxBodyBytes: num('MAX_BODY_BYTES', 1_048_576, 1024, 64 * 1024 * 1024),
    rateLimitPerMinute: num('RATE_LIMIT_PER_MINUTE', 300, 1, 1_000_000),
    authMaxFailures: num('AUTH_MAX_FAILURES', 5, 1, 1000),
    defaultModel: raw('DEFAULT_MODEL') ?? 'opus',
    allowedModels: list('ALLOWED_MODELS', ['opus', 'sonnet', 'haiku', 'claude-*']),
    maxEffort: effortOf('MAX_EFFORT', 'high'),
    claudeBin: raw('CLAUDE_BIN') ?? 'claude',
    researchTools: list('RESEARCH_TOOLS', ['WebSearch', 'WebFetch', 'Read', 'Write', 'Edit', 'Glob', 'Grep']),
    repoTools: list('REPO_TOOLS', ['Read', 'Glob', 'Grep', 'Edit', 'Write']),
    passEnv: list('PASS_ENV'),
    oauth,
    autoUpdate: bool('AUTO_UPDATE', true),
    pinVersion,
    sharedTasks: bool('SHARED_TASKS'),
    logLevel: logLevel as Config['logLevel'],
  };
}

export function modelAllowed(config: Pick<Config, 'allowedModels'>, model: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/.test(model)) return false;
  return config.allowedModels.some((pattern) => (pattern.endsWith('*') ? model.startsWith(pattern.slice(0, -1)) : pattern === model));
}

export function defaultEffort(config: Pick<Config, 'maxEffort'>): Effort {
  return EFFORTS.indexOf(config.maxEffort) < EFFORTS.indexOf('high') ? config.maxEffort : 'high';
}
