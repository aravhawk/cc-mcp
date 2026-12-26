import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LockoutTracker, SlidingWindowLimiter } from '../src/auth/ratelimit.js';
import { ConfigError, loadConfig, modelAllowed } from '../src/config.js';
import { compareVersions } from '../src/util/version.js';
import { redact, registerSecret } from '../src/redact.js';
import { buildChildEnv } from '../src/tasks/env.js';
import { buildClaudeArgs } from '../src/tasks/claude.js';
import { parseQuery } from '../src/tasks/search.js';
import type { TaskMeta } from '../src/tasks/types.js';
import { detectUsageLimit, parseReset } from '../src/tasks/usage-limit.js';
import { checkPort, nextFreePort, parsePort } from '../src/util/port.js';
import { resolveLimits } from '../src/tasks/validate.js';
import { resolveWorkspace, validateRepoUrl } from '../src/tasks/workspace.js';
import { UserError } from '../src/errors.js';
import { withLock, writeJsonAtomic } from '../src/util/fs.js';
import { parseDuration } from '../src/util/duration.js';
import { processMatches } from '../src/util/process.js';

it('cleans up a staged JSON file if the destination cannot be replaced', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-mcp-json-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'server.json');
  await mkdir(file);
  await expect(writeJsonAtomic(file, { pid: 123 })).rejects.toMatchObject({ code: 'EISDIR' });
  expect(await readdir(dir)).toEqual(['server.json']);
});

describe('SlidingWindowLimiter', () => {
  it('allows up to the limit then blocks until the window slides', () => {
    const limiter = new SlidingWindowLimiter(2, 1000);
    expect(limiter.hit('a', 0).allowed).toBe(true);
    expect(limiter.hit('a', 100).allowed).toBe(true);
    const blocked = limiter.hit('a', 200);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBe(1);
    expect(limiter.hit('b', 200).allowed).toBe(true);
    expect(limiter.hit('a', 1001).allowed).toBe(true);
  });

  it('stays bounded when many distinct keys arrive', () => {
    const limiter = new SlidingWindowLimiter(1, 60_000, 50);
    for (let i = 0; i < 500; i += 1) limiter.hit(`ip-${i}`, i);
    expect((limiter as unknown as { hits: Map<string, unknown> }).hits.size).toBeLessThanOrEqual(50);
  });
});

describe('LockoutTracker', () => {
  const opts = { maxFailures: 3, baseMs: 1000, maxMs: 8000 };

  it('locks after N failures with exponentially growing durations, capped', () => {
    const t = new LockoutTracker(opts);
    let now = 0;
    const lockSeconds: number[] = [];
    for (let round = 0; round < 5; round += 1) {
      expect(t.fail('ip', now)).toBe(false);
      expect(t.fail('ip', now)).toBe(false);
      expect(t.fail('ip', now)).toBe(true);
      lockSeconds.push(t.check('ip', now).retryAfterSec);
      now += lockSeconds.at(-1)! * 1000 + 1;
      expect(t.check('ip', now).allowed).toBe(true);
    }
    expect(lockSeconds).toEqual([1, 2, 4, 8, 8]);
  });

  it('does not affect other keys and resets on success', () => {
    const t = new LockoutTracker(opts);
    t.fail('a', 0);
    t.fail('a', 0);
    t.success('a', 1);
    t.fail('a', 2);
    t.fail('a', 2);
    expect(t.check('a', 3).allowed).toBe(true);
    expect(t.fail('a', 3)).toBe(true);
    expect(t.check('b', 3).allowed).toBe(true);
  });

  it('forgets old failures outside the window', () => {
    const t = new LockoutTracker({ ...opts, windowMs: 1000 });
    t.fail('a', 0);
    t.fail('a', 0);
    expect(t.fail('a', 5000)).toBe(false);
  });
});

const fakeKey = (kind: string) => ['sk', 'ant', kind, 'abcdefgh'].join('-');

describe('redact', () => {
  it('removes tokens, bearer headers, env assignments and registered secrets', () => {
    registerSecret('super-secret-value-123');
    const input = [
      'token ccm_' + 'a'.repeat(43),
      ['Authorization:', 'Bearer', 'abcdefghijklmnop'].join(' '),
      'CLAUDE_CODE_OAUTH_TOKEN=' + fakeKey('oat01'),
      'key ' + fakeKey('api03'),
      'value super-secret-value-123',
      '{"access_token":"abcdef123456"}',
    ].join('\n');
    const out = redact(input);
    expect(out).not.toMatch(/ccm_a{10}/);
    expect(out).not.toContain('abcdefghijklmnop');
    expect(out).not.toContain('sk-ant');
    expect(out).not.toContain('super-secret-value-123');
    expect(out).not.toContain('abcdef123456');
    expect(out).toContain('[redacted');
  });
});

describe('config', () => {
  it('has secure defaults', () => {
    const c = loadConfig({ CC_MCP_HOME: '/tmp/x' });
    expect(c.host).toBe('127.0.0.1');
    expect(c.maxConcurrent).toBe(2);
    expect(c.rateLimitPerMinute).toBe(300);
    expect(c.repoUrlHosts).toEqual([]);
    expect(c.allowedRoots).toEqual([]);
    expect(c.trustProxy).toBe(false);
    expect(c.oauth).toBe(false);
    expect(c.maxEffort).toBe('high');
    expect(c.defaultModel).toBe('opus');
    expect(c.researchDir).toBe('/tmp/x/research');
    expect(c.dataDir).toBe('/tmp/x/data');
    expect(c.allowedHosts).toContain('localhost');
  });

  it('adds the public hostname to allowed hosts and validates input', () => {
    expect(loadConfig({ CC_MCP_PUBLIC_URL: 'https://cc.example.com/ignored' }).allowedHosts).toContain('cc.example.com');
    expect(() => loadConfig({ CC_MCP_OAUTH: 'true' })).toThrow(ConfigError);
    expect(() => loadConfig({ CC_MCP_PORT: 'abc' })).toThrow(ConfigError);
    expect(() => loadConfig({ CC_MCP_MAX_EFFORT: 'turbo' })).toThrow(/must be one of/);
    expect(() => loadConfig({ CC_MCP_DEFAULT_MINUTES: '90', CC_MCP_MAX_MINUTES: '60' })).toThrow(/cannot exceed/);
    expect(() => loadConfig({ CC_MCP_ALLOWED_ROOTS: 'relative/path' })).toThrow(ConfigError);
  });

  it('filters models', () => {
    const c = loadConfig({});
    expect(modelAllowed(c, 'opus')).toBe(true);
    expect(modelAllowed(c, 'claude-opus-4-1')).toBe(true);
    expect(modelAllowed(c, 'gpt-4')).toBe(false);
    expect(modelAllowed(c, 'opus; rm -rf /')).toBe(false);
    expect(modelAllowed(c, '--bare')).toBe(false);
  });
});

describe('child env allowlist', () => {
  it('passes auth for Claude but not server secrets', () => {
    const env = buildChildEnv(
      { PATH: '/bin', HOME: '/home/pi', CLAUDE_CODE_OAUTH_TOKEN: 'tok', ANTHROPIC_API_KEY: 'key', CC_MCP_SECRET: 's', AWS_SECRET_ACCESS_KEY: 'a', LC_ALL: 'C' },
      [],
    );
    expect(env).toMatchObject({ PATH: '/bin', HOME: '/home/pi', CLAUDE_CODE_OAUTH_TOKEN: 'tok', LC_ALL: 'C' });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CC_MCP_SECRET).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(buildChildEnv({ ANTHROPIC_API_KEY: 'key' }, ['ANTHROPIC_API_KEY']).ANTHROPIC_API_KEY).toBe('key');
  });
});

describe('workspace resolution', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-ws-')));
  const allowed = join(base, 'allowed');
  const outside = join(base, 'outside');
  mkdirSync(join(allowed, 'proj'), { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, join(allowed, 'escape'));
  const cfg = {
    allowedRoots: [allowed],
    researchDir: join(base, 'research'),
    dataDir: join(base, 'data'),
    repoUrlHosts: [] as string[],
  };

  it('defaults to a managed scratch directory', async () => {
    const ws = await resolveWorkspace(cfg, 't_abc1234567', 'My Task!', {});
    expect(ws.workspace).toBe('research');
    expect(ws.cwd).toBe(join(base, 'research', 't_abc1234567-my-task'));
  });

  it('accepts only paths inside allowed roots, resolving symlinks', async () => {
    expect((await resolveWorkspace(cfg, 't_abc1234567', undefined, { path: join(allowed, 'proj') })).cwd).toBe(join(allowed, 'proj'));
    await expect(resolveWorkspace(cfg, 't_x', undefined, { path: outside })).rejects.toThrow(/outside the allowed roots/);
    await expect(resolveWorkspace(cfg, 't_x', undefined, { path: join(allowed, 'escape') })).rejects.toThrow(/outside the allowed roots/);
    await expect(resolveWorkspace(cfg, 't_x', undefined, { path: join(allowed, 'proj', '..', '..', 'outside') })).rejects.toThrow(/outside/);
    await expect(resolveWorkspace(cfg, 't_x', undefined, { path: 'relative' })).rejects.toThrow(/absolute/);
    await expect(resolveWorkspace({ ...cfg, allowedRoots: [] }, 't_x', undefined, { path: allowed })).rejects.toThrow(/disabled/);
    await expect(resolveWorkspace(cfg, 't_x', undefined, { path: allowed, repo_url: 'https://github.com/a/b' })).rejects.toBeInstanceOf(UserError);
  });

  it('keeps repo_url off by default and validates it when on', () => {
    expect(() => validateRepoUrl(cfg, 'https://github.com/a/b')).toThrow(/disabled/);
    const on = { ...cfg, repoUrlHosts: ['github.com'] };
    expect(validateRepoUrl(on, 'https://github.com/aravhawk/cc-mcp')).toBe('https://github.com/aravhawk/cc-mcp');
    for (const bad of ['http://github.com/a/b', 'https://evil.com/a/b', 'https://user:pw@github.com/a/b', 'file:///etc/passwd', 'https://github.com/a/b?x=1', 'https://github.com/a', 'ssh://git@github.com/a/b']) {
      expect(() => validateRepoUrl(on, bad), bad).toThrow(UserError);
    }
  });
});

describe('buildClaudeArgs', () => {
  const meta: TaskMeta = {
    id: 't_x', owner: 'o', tags: [], prompt: 'p', workspace: 'path', cwd: '/w', model: 'opus', effort: 'high',
    allowedTools: ['Read', 'Bash(git status *)', 'Bash(git diff *)'], maxMinutes: 5, maxBudgetUsd: 2,
    sessionId: '33333333-3333-4333-8333-333333333333', createdAt: '2026-01-01T00:00:00Z',
  };
  const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  it('limits tools to bare names and pre-approves the patterns', () => {
    const args = buildClaudeArgs(meta, { sessionEstablished: false, costUsd: 0 });
    expect(value(args, '--tools')).toBe('Read,Bash');
    expect(value(args, '--allowedTools')).toBe('Read,Bash(git status *),Bash(git diff *)');
    expect(args).toContain('--strict-mcp-config');
    expect(value(args, '--permission-mode')).toBe('acceptEdits');
    expect(args).not.toContain('--bare');
  });

  it('starts a session once, then resumes it with the remaining budget', () => {
    const first = buildClaudeArgs(meta, { sessionEstablished: false, costUsd: 0 });
    expect(value(first, '--session-id')).toBe(meta.sessionId);
    expect(value(first, '--max-budget-usd')).toBe('2.00');
    const later = buildClaudeArgs(meta, { sessionEstablished: true, costUsd: 1.25 });
    expect(value(later, '--resume')).toBe(meta.sessionId);
    expect(later).not.toContain('--session-id');
    expect(value(later, '--max-budget-usd')).toBe('0.75');
  });
});

describe('resolveLimits', () => {
  const config = loadConfig({ CC_MCP_MAX_BUDGET_USD: '5' });

  it('applies server defaults', () => {
    expect(resolveLimits(config, {})).toEqual({ model: 'opus', effort: 'high', maxMinutes: 30, maxBudgetUsd: 5 });
  });

  it('rejects values above the operator ceilings', () => {
    expect(() => resolveLimits(config, { effort: 'max' })).toThrow(/exceeds/);
    expect(() => resolveLimits(config, { max_minutes: 241 })).toThrow(/between 1 and 240/);
    expect(() => resolveLimits(config, { max_minutes: 1.5 })).toThrow(UserError);
    expect(() => resolveLimits(config, { max_budget_usd: 6 })).toThrow(/at most 5/);
    expect(() => resolveLimits(config, { model: 'gpt-4' })).toThrow(/not allowed/);
  });

  it('lets the operator raise the effort ceiling and lowers the default to fit a lower one', () => {
    expect(resolveLimits(loadConfig({ CC_MCP_MAX_EFFORT: 'max' }), { effort: 'max' }).effort).toBe('max');
    expect(resolveLimits(loadConfig({ CC_MCP_MAX_EFFORT: 'low' }), {}).effort).toBe('low');
  });
});

describe('parseQuery', () => {
  it('splits words and keeps quoted phrases together', () => {
    expect(parseQuery('Pelican "water bird" facts')).toEqual(['pelican', 'water bird', 'facts']);
    expect(parseQuery('   ')).toEqual([]);
  });
});

describe('withLock', () => {
  it('breaks a lock left behind by a process that no longer exists', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-lock-')));
    const file = join(dir, 'state.json');
    mkdirSync(`${file}.lock`);
    writeFileSync(join(`${file}.lock`, 'pid'), '2147483646');
    const started = Date.now();
    await expect(withLock(file, async () => 'ok')).resolves.toBe('ok');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('serialises concurrent holders', async () => {
    const file = join(realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-lock-'))), 'state.json');
    let active = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        withLock(file, async () => {
          active += 1;
          max = Math.max(max, active);
          await new Promise((r) => setTimeout(r, 5));
          active -= 1;
        }),
      ),
    );
    expect(max).toBe(1);
  });
});

describe('misc', () => {
  it('parses durations', () => {
    expect(parseDuration('90d')).toBe(90 * 86_400_000);
    expect(parseDuration('15m')).toBe(900_000);
    expect(() => parseDuration('soon')).toThrow();
  });
  it('compares versions', () => {
    expect(compareVersions('2.1.332', '2.1.0')).toBeGreaterThan(0);
    expect(compareVersions('1.9.9', '2.0.0')).toBeLessThan(0);
    expect(compareVersions('2.1.0', '2.1.0')).toBe(0);
  });
});

describe('processMatches', () => {
  it('recognises a live process by a marker in its command line, and nothing else', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 't_marker123'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 100));
    expect(processMatches(child.pid, 't_marker123')).toBe(true);
    expect(processMatches(child.pid, 't_other')).toBe(false);
    expect(processMatches(undefined, 't_marker123')).toBe(false);
    expect(processMatches(child.pid, undefined)).toBe(false);
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    expect(processMatches(child.pid, 't_marker123')).toBe(false);
  });
});

describe('usage limit detection', () => {
  const real = "You've hit your 5-hour limit · resets 10:20pm (America/Chicago)";
  const now = Date.parse('2026-11-30T12:00:00Z');

  it('resolves a time without a date to the next occurrence in the named zone', () => {
    expect(parseReset(real, now)).toEqual({ resetsAt: '2026-12-01T04:20:00.000Z', timezone: 'America/Chicago' });
    expect(parseReset(real, Date.parse('2026-12-01T05:00:00Z'))?.resetsAt).toBe('2026-12-02T04:20:00.000Z');
  });

  it('resolves a dated reset, across daylight saving, and a bare hour', () => {
    expect(parseReset('resets Dec 3, 10:20pm (America/Chicago)', now)?.resetsAt).toBe('2026-12-04T04:20:00.000Z');
    expect(parseReset('resets Jul 4 at 9am (America/Chicago)', now)?.resetsAt).toBe('2027-07-04T14:00:00.000Z');
    expect(parseReset('resets 12am (UTC)', now)?.resetsAt).toBe('2026-12-01T00:00:00.000Z');
  });

  it('ignores text without a reset time and a zone it cannot use', () => {
    expect(parseReset("You've hit your monthly spend limit.", now)).toBeUndefined();
    expect(parseReset('resets 10:20pm (Mars/Olympus)', now)?.timezone).not.toBe('Mars/Olympus');
  });

  it.each([
    [real, '5-hour limit'],
    ["You\u2019ve hit your weekly limit · resets 10:20pm (America/Chicago)", 'weekly limit'],
    ["You've hit your Opus limit · resets 1am (UTC)", 'Opus limit'],
    ["You've hit your session limit", 'session limit'],
    ["You've hit your monthly spend limit.", 'monthly spend limit'],
    ['Claude AI usage limit reached|1767225600', undefined],
  ])('detects %s', (text, limit) => {
    const found = detectUsageLimit({ texts: [text], now });
    expect(found).toBeDefined();
    expect(found?.limit.limit).toBe(limit);
  });

  it('does not take ordinary failures for a limit', () => {
    expect(detectUsageLimit({ texts: ['boom: simulated failure', '', 'rate limit headers were parsed'] })).toBeUndefined();
  });

  it('lets structured fields override the text', () => {
    const found = detectUsageLimit({ structured: { rateLimitType: 'five_hour', resetsAt: 1798000000 }, texts: [real], now });
    expect(found?.limit).toEqual({ limit: '5-hour limit', resetsAt: '2026-12-23T04:26:40.000Z', timezone: 'America/Chicago' });
    const bare = detectUsageLimit({ structured: {}, texts: ['unrecognised wording'] });
    expect(bare?.limit).toEqual({});
    expect(bare?.message).toContain("You've hit your usage limit");
  });
});

describe('port helpers', () => {
  it('parses whole ports from 1 to 65535 only', () => {
    expect(parsePort(' 8787 ')).toEqual({ ok: true, port: 8787 });
    for (const bad of ['', '0', '65536', '80.5', '-1', 'abc', '1e3']) expect(parsePort(bad).ok).toBe(false);
  });

  it('sees a port that something is listening on, and skips past it', async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
    const busy = (holder.address() as { port: number }).port;
    try {
      expect(await checkPort(busy, '127.0.0.1')).toEqual({ ok: false, reason: `port ${busy} is already in use on 127.0.0.1` });
      const next = await nextFreePort(busy, '127.0.0.1');
      expect(next).toBeGreaterThan(busy);
      expect((await checkPort(next, '127.0.0.1')).ok).toBe(true);
    } finally {
      holder.close();
    }
  });
});
