import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export const PERMISSION_MODES = ['acceptEdits', 'auto', 'dontAsk', 'manual', 'plan'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export class ConfigError extends Error {}

export interface Config {
  host: string;
  port: number;
  home: string;
  dataDir: string;
  researchDir: string;
  publicUrl?: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  trustProxy: boolean;
  allowedRoots: string[];
  allowRepoUrl: boolean;
  repoUrlHosts: string[];
  maxConcurrent: number;
  maxQueue: number;
  defaultMaxMinutes: number;
  maxMinutesCeiling: number;
  maxBudgetUsd?: number;
  defaultModel: string;
  allowedModels: string[];
  defaultEffort: Effort;
  maxEffort: Effort;
  claudeBin: string;
  researchTools: string[];
  repoTools: string[];
  permissionMode: PermissionMode;
  inheritMcp: boolean;
  passEnv: string[];
  oauth: boolean;
  maxBodyBytes: number;
  rateLimitPerMinute: number;
  authMaxFailures: number;
  lockoutBaseSeconds: number;
  lockoutMaxSeconds: number;
  requestTimeoutSeconds: number;
  maxWaitSeconds: number;
  sharedTasks: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent';
}

type Env = Record<string, string | undefined>;

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export function loadConfig(env: Env = process.env): Config {
  const raw = (key: string): string | undefined => {
    const value = env[`CC_MCP_${key}`]?.trim();
    return value ? value : undefined;
  };
  const str = (key: string, fallback: string): string => raw(key) ?? fallback;
  const list = (key: string, fallback: string[]): string[] => {
    const value = raw(key);
    if (value === undefined) return fallback;
    return value.split(',').map((s) => s.trim()).filter(Boolean);
  };
  const bool = (key: string, fallback: boolean): boolean => {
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
  const oneOf = <T extends string>(key: string, fallback: T, options: readonly T[]): T => {
    const value = raw(key) ?? fallback;
    if (!(options as readonly string[]).includes(value)) throw new ConfigError(`CC_MCP_${key} must be one of: ${options.join(', ')}`);
    return value as T;
  };

  const home = resolve(expandHome(str('HOME', join(homedir(), 'cc-mcp'))));
  const dataDir = resolve(expandHome(str('DATA_DIR', join(home, 'data'))));
  const researchDir = resolve(expandHome(str('RESEARCH_DIR', join(home, 'research'))));

  let publicUrl = raw('PUBLIC_URL');
  if (publicUrl) {
    try {
      const url = new URL(publicUrl);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('bad protocol');
      publicUrl = url.origin;
    } catch {
      throw new ConfigError('CC_MCP_PUBLIC_URL must be an absolute URL such as https://cc.example.com');
    }
  }

  const allowedHosts = [
    ...LOOPBACK_HOSTS,
    ...(publicUrl ? [new URL(publicUrl).hostname] : []),
    ...list('ALLOWED_HOSTS', []),
  ].map((h) => h.toLowerCase().replace(/^\[|\]$/g, ''));

  const allowedRoots = list('ALLOWED_ROOTS', []).map((p) => {
    const expanded = expandHome(p);
    if (!isAbsolute(expanded)) throw new ConfigError(`CC_MCP_ALLOWED_ROOTS entries must be absolute paths: ${p}`);
    return resolve(expanded);
  });

  const oauth = bool('OAUTH', false);
  if (oauth && !publicUrl) throw new ConfigError('CC_MCP_OAUTH=true requires CC_MCP_PUBLIC_URL (the issuer URL clients will see)');

  const defaultEffort = oneOf('DEFAULT_EFFORT', 'high', EFFORTS);
  const maxEffort = oneOf('MAX_EFFORT', 'high', EFFORTS);
  if (EFFORTS.indexOf(defaultEffort) > EFFORTS.indexOf(maxEffort)) {
    throw new ConfigError('CC_MCP_DEFAULT_EFFORT cannot exceed CC_MCP_MAX_EFFORT');
  }

  const rawPermission = raw('PERMISSION_MODE');
  if (rawPermission === 'bypassPermissions') {
    throw new ConfigError('CC_MCP_PERMISSION_MODE=bypassPermissions is not supported: cc-mcp never runs Claude Code without permission checks');
  }

  const defaultMaxMinutes = num('MAX_MINUTES', 30, 1, 24 * 60);
  const maxMinutesCeiling = num('MAX_MINUTES_CEILING', Math.max(defaultMaxMinutes, 240), 1, 7 * 24 * 60);
  if (defaultMaxMinutes > maxMinutesCeiling) throw new ConfigError('CC_MCP_MAX_MINUTES cannot exceed CC_MCP_MAX_MINUTES_CEILING');

  const budget = raw('MAX_BUDGET_USD');

  return {
    host: str('HOST', '127.0.0.1'),
    port: num('PORT', 8787, 0, 65535),
    home,
    dataDir,
    researchDir,
    publicUrl,
    allowedHosts: [...new Set(allowedHosts)],
    allowedOrigins: list('ALLOWED_ORIGINS', []),
    trustProxy: bool('TRUST_PROXY', false),
    allowedRoots,
    allowRepoUrl: bool('ALLOW_REPO_URL', false),
    repoUrlHosts: list('REPO_URL_HOSTS', ['github.com']).map((h) => h.toLowerCase()),
    maxConcurrent: num('MAX_CONCURRENT', 2, 1, 32),
    maxQueue: num('MAX_QUEUE', 20, 0, 1000),
    defaultMaxMinutes,
    maxMinutesCeiling,
    maxBudgetUsd: budget === undefined ? undefined : num('MAX_BUDGET_USD', 0, 0.01, 100_000),
    defaultModel: str('DEFAULT_MODEL', 'opus'),
    allowedModels: list('ALLOWED_MODELS', ['opus', 'sonnet', 'haiku', 'claude-*']),
    defaultEffort,
    maxEffort,
    claudeBin: str('CLAUDE_BIN', 'claude'),
    researchTools: list('RESEARCH_TOOLS', ['WebSearch', 'WebFetch', 'Read', 'Write', 'Edit', 'Glob', 'Grep']),
    repoTools: list('REPO_TOOLS', ['Read', 'Glob', 'Grep', 'Edit', 'Write']),
    permissionMode: oneOf('PERMISSION_MODE', 'acceptEdits', PERMISSION_MODES),
    inheritMcp: bool('INHERIT_MCP', false),
    passEnv: list('PASS_ENV', []),
    oauth,
    maxBodyBytes: num('MAX_BODY_BYTES', 1_048_576, 1024, 64 * 1024 * 1024),
    rateLimitPerMinute: num('RATE_LIMIT_PER_MINUTE', 300, 1, 1_000_000),
    authMaxFailures: num('AUTH_MAX_FAILURES', 5, 1, 1000),
    lockoutBaseSeconds: num('LOCKOUT_BASE_SECONDS', 60, 1, 86_400),
    lockoutMaxSeconds: num('LOCKOUT_MAX_SECONDS', 3600, 1, 7 * 86_400),
    requestTimeoutSeconds: num('REQUEST_TIMEOUT_SECONDS', 30, 1, 600),
    maxWaitSeconds: num('MAX_WAIT_SECONDS', 90, 1, 600),
    sharedTasks: bool('SHARED_TASKS', false),
    logLevel: oneOf('LOG_LEVEL', 'info', ['debug', 'info', 'warn', 'error', 'silent'] as const),
  };
}

export function modelAllowed(config: Pick<Config, 'allowedModels'>, model: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/.test(model)) return false;
  return config.allowedModels.some((pattern) =>
    pattern.endsWith('*') ? model.startsWith(pattern.slice(0, -1)) : pattern === model,
  );
}
