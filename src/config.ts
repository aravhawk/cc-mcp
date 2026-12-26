import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parsePublicUrl } from './util/url.js';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly key?: string,
  ) {
    super(message);
  }
}

export interface ConfigProblem {
  /** The environment variable, for example CC_MCP_PUBLIC_URL. */
  key: string;
  message: string;
}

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

/**
 * Reads every setting and reports every bad one instead of stopping at the first. A bad value falls back to its
 * default in the returned config, so setup and doctor can still run and help fix it; loadConfig is the strict form.
 */
export function parseConfig(env: Env = process.env): { config: Config; problems: ConfigProblem[] } {
  const problems: ConfigProblem[] = [];
  const raw = (key: string): string | undefined => env[`CC_MCP_${key}`]?.trim() || undefined;
  const field = <T>(key: string, fallback: T, read: () => T): T => {
    try {
      return read();
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      problems.push({ key: `CC_MCP_${key}`, message: err.message });
      return fallback;
    }
  };
  const fail = (key: string, message: string): never => {
    throw new ConfigError(message, `CC_MCP_${key}`);
  };

  const list = (key: string, fallback: string[] = []): string[] => raw(key)?.split(',').map((s) => s.trim()).filter(Boolean) ?? fallback;
  const bool = (key: string, fallback = false): boolean => {
    const value = raw(key)?.toLowerCase();
    if (value === undefined) return fallback;
    if (['1', 'true', 'yes', 'on'].includes(value)) return true;
    if (['0', 'false', 'no', 'off'].includes(value)) return false;
    return fail(key, `CC_MCP_${key} must be true or false (got "${raw(key)}")`);
  };
  const num = (key: string, fallback: number, min: number, max: number, whole = true): number => {
    const value = raw(key);
    if (value === undefined) return fallback;
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max || (whole && !Number.isInteger(n))) {
      return fail(key, `CC_MCP_${key} must be a ${whole ? 'whole number' : 'number'} between ${min} and ${max} (got "${value}")`);
    }
    return n;
  };
  const oneOf = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
    const value = raw(key) ?? fallback;
    if (!(allowed as readonly string[]).includes(value)) return fail(key, `CC_MCP_${key} must be one of: ${allowed.join(', ')} (got "${value}")`);
    return value as T;
  };

  const home = resolve(expandHome(raw('HOME') ?? join(homedir(), 'cc-mcp')));

  const publicUrl = field<string | undefined>('PUBLIC_URL', undefined, () => {
    const value = raw('PUBLIC_URL');
    if (!value) return undefined;
    const parsed = parsePublicUrl(value);
    return parsed.ok ? parsed.url : fail('PUBLIC_URL', `CC_MCP_PUBLIC_URL: ${parsed.reason}`);
  });
  const oauth = field('OAUTH', false, () => {
    const enabled = bool('OAUTH');
    if (enabled && !publicUrl) fail('OAUTH', 'CC_MCP_OAUTH=true requires a valid CC_MCP_PUBLIC_URL (the issuer URL clients will see)');
    return enabled;
  });

  const allowedRoots = field<string[]>('ALLOWED_ROOTS', [], () =>
    list('ALLOWED_ROOTS').map((p) => {
      const expanded = expandHome(p);
      if (!isAbsolute(expanded)) fail('ALLOWED_ROOTS', `CC_MCP_ALLOWED_ROOTS entries must be absolute paths (got "${p}")`);
      return resolve(expanded);
    }),
  );

  const defaultMinutes = field('DEFAULT_MINUTES', 30, () => num('DEFAULT_MINUTES', 30, 1, 10_080));
  const maxMinutes = field('MAX_MINUTES', Math.max(defaultMinutes, 240), () => {
    const value = num('MAX_MINUTES', Math.max(defaultMinutes, 240), 1, 10_080);
    if (defaultMinutes > value) fail('MAX_MINUTES', 'CC_MCP_DEFAULT_MINUTES cannot exceed CC_MCP_MAX_MINUTES');
    return value;
  });

  const pinVersion = field<string | undefined>('PIN_VERSION', undefined, () => {
    const value = raw('PIN_VERSION')?.replace(/^v/, '');
    if (value !== undefined && !/^\d+\.\d+\.\d+$/.test(value)) fail('PIN_VERSION', `CC_MCP_PIN_VERSION must look like 1.2.3 (got "${raw('PIN_VERSION')}")`);
    return value;
  });

  const hostList = (key: string): string[] =>
    field<string[]>(key, [], () =>
      list(key).map((host) => {
        if (!/^[a-z0-9.-]+$|^\[?[0-9a-f:]+\]?$/i.test(host)) return fail(key, `CC_MCP_${key} takes bare hostnames such as cc.example.com, without scheme, port or path (got "${host}")`);
        return host.toLowerCase();
      }),
    );
  const origins = field<string[]>('ALLOWED_ORIGINS', [], () =>
    list('ALLOWED_ORIGINS').map((entry) => {
      try {
        const url = new URL(entry);
        if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
      } catch {
        /* reported below */
      }
      return fail('ALLOWED_ORIGINS', `CC_MCP_ALLOWED_ORIGINS takes origins such as https://app.example.com (got "${entry}")`);
    }),
  );
  const host = field('HOST', '127.0.0.1', () => {
    const value = raw('HOST') ?? '127.0.0.1';
    if (!isIP(value) && !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(value)) return fail('HOST', `CC_MCP_HOST takes an address to bind such as 127.0.0.1, without scheme or port (got "${value}")`);
    return value;
  });
  const allowedModels = list('ALLOWED_MODELS', ['opus', 'sonnet', 'haiku', 'claude-*']);
  const defaultModel = field('DEFAULT_MODEL', 'opus', () => {
    const value = raw('DEFAULT_MODEL') ?? 'opus';
    if (!modelAllowed({ allowedModels }, value)) return fail('DEFAULT_MODEL', `CC_MCP_DEFAULT_MODEL "${value}" is not in CC_MCP_ALLOWED_MODELS (${allowedModels.join(', ')})`);
    return value;
  });
  const allowedHosts = ['localhost', '127.0.0.1', '::1', ...(publicUrl ? [new URL(publicUrl).hostname] : []), ...hostList('ALLOWED_HOSTS')];

  return {
    problems,
    config: {
      home,
      host,
      port: field('PORT', 8787, () => num('PORT', 8787, 0, 65535)),
      dataDir: join(home, 'data'),
      researchDir: join(home, 'research'),
      publicUrl,
      allowedHosts: [...new Set(allowedHosts.map((h) => h.toLowerCase().replace(/^\[|\]$/g, '')))],
      allowedOrigins: origins,
      trustProxy: field('TRUST_PROXY', false, () => bool('TRUST_PROXY')),
      allowedRoots,
      repoUrlHosts: hostList('REPO_URL_HOSTS'),
      maxConcurrent: field('MAX_CONCURRENT', 2, () => num('MAX_CONCURRENT', 2, 1, 32)),
      maxQueue: field('MAX_QUEUE', 20, () => num('MAX_QUEUE', 20, 0, 1000)),
      defaultMinutes,
      maxMinutes,
      maxBudgetUsd: field<number | undefined>('MAX_BUDGET_USD', undefined, () => (raw('MAX_BUDGET_USD') === undefined ? undefined : num('MAX_BUDGET_USD', 0, 0.01, 100_000, false))),
      maxWaitSeconds: field('MAX_WAIT_SECONDS', 90, () => num('MAX_WAIT_SECONDS', 90, 1, 600)),
      maxBodyBytes: field('MAX_BODY_BYTES', 1_048_576, () => num('MAX_BODY_BYTES', 1_048_576, 1024, 64 * 1024 * 1024)),
      rateLimitPerMinute: field('RATE_LIMIT_PER_MINUTE', 300, () => num('RATE_LIMIT_PER_MINUTE', 300, 1, 1_000_000)),
      authMaxFailures: field('AUTH_MAX_FAILURES', 5, () => num('AUTH_MAX_FAILURES', 5, 1, 1000)),
      defaultModel,
      allowedModels,
      maxEffort: field<Effort>('MAX_EFFORT', 'high', () => oneOf('MAX_EFFORT', EFFORTS, 'high')),
      claudeBin: raw('CLAUDE_BIN') ?? 'claude',
      researchTools: list('RESEARCH_TOOLS', ['WebSearch', 'WebFetch', 'Read', 'Write', 'Edit', 'Glob', 'Grep']),
      repoTools: list('REPO_TOOLS', ['Read', 'Glob', 'Grep', 'Edit', 'Write']),
      passEnv: list('PASS_ENV'),
      oauth,
      autoUpdate: field('AUTO_UPDATE', true, () => bool('AUTO_UPDATE', true)),
      pinVersion,
      sharedTasks: field('SHARED_TASKS', false, () => bool('SHARED_TASKS')),
      logLevel: field<Config['logLevel']>('LOG_LEVEL', 'info', () => oneOf('LOG_LEVEL', ['debug', 'info', 'warn', 'error', 'silent'], 'info')),
    },
  };
}

export function loadConfig(env: Env = process.env): Config {
  const { config, problems } = parseConfig(env);
  if (problems[0]) throw new ConfigError(problems[0].message, problems[0].key);
  return config;
}

export function modelAllowed(config: Pick<Config, 'allowedModels'>, model: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/.test(model)) return false;
  return config.allowedModels.some((pattern) => (pattern.endsWith('*') ? model.startsWith(pattern.slice(0, -1)) : pattern === model));
}

export function defaultEffort(config: Pick<Config, 'maxEffort'>): Effort {
  return EFFORTS.indexOf(config.maxEffort) < EFFORTS.indexOf('high') ? config.maxEffort : 'high';
}
