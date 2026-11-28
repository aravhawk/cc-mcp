import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LockoutTracker, SlidingWindowLimiter } from '../src/auth/ratelimit.js';
import { ConfigError, loadConfig, modelAllowed } from '../src/config.js';
import { compareVersions } from '../src/doctor.js';
import { redact, registerSecret } from '../src/redact.js';
import { buildChildEnv } from '../src/tasks/env.js';
import { resolveWorkspace, validateRepoUrl } from '../src/tasks/workspace.js';
import { UserError } from '../src/errors.js';
import { withLock } from '../src/util/fs.js';
import { parseDuration } from '../src/util/misc.js';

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
    expect(c.allowRepoUrl).toBe(false);
    expect(c.allowedRoots).toEqual([]);
    expect(c.trustProxy).toBe(false);
    expect(c.oauth).toBe(false);
    expect(c.inheritMcp).toBe(false);
    expect(c.defaultEffort).toBe('high');
    expect(c.maxEffort).toBe('high');
    expect(c.defaultModel).toBe('opus');
    expect(c.researchDir).toBe('/tmp/x/research');
    expect(c.allowedHosts).toContain('localhost');
  });

  it('adds the public hostname to allowed hosts and validates input', () => {
    expect(loadConfig({ CC_MCP_PUBLIC_URL: 'https://cc.example.com/ignored' }).allowedHosts).toContain('cc.example.com');
    expect(() => loadConfig({ CC_MCP_OAUTH: 'true' })).toThrow(ConfigError);
    expect(() => loadConfig({ CC_MCP_PORT: 'abc' })).toThrow(ConfigError);
    expect(() => loadConfig({ CC_MCP_PERMISSION_MODE: 'bypassPermissions' })).toThrow(/never runs Claude Code without permission/);
    expect(() => loadConfig({ CC_MCP_DEFAULT_EFFORT: 'max' })).toThrow(/cannot exceed/);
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
    allowRepoUrl: false,
    repoUrlHosts: ['github.com'],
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
    const on = { ...cfg, allowRepoUrl: true };
    expect(validateRepoUrl(on, 'https://github.com/aravhawk/cc-mcp')).toBe('https://github.com/aravhawk/cc-mcp');
    for (const bad of ['http://github.com/a/b', 'https://evil.com/a/b', 'https://user:pw@github.com/a/b', 'file:///etc/passwd', 'https://github.com/a/b?x=1', 'https://github.com/a', 'ssh://git@github.com/a/b']) {
      expect(() => validateRepoUrl(on, bad), bad).toThrow(UserError);
    }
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
