import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { checkNodeVersion, formatChecks, runDoctor } from '../src/commands/doctor.js';
import { fakeClaude, root } from './helpers.js';

// Give doctor a deterministic host while keeping each test's real temporary home.
const host = vi.hoisted(() => ({ cloudflared: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>();
  return {
    ...fs,
    access: (path: string, mode?: number) => path === '/etc/cloudflared/config.yml' ? Promise.reject(new Error('absent')) : fs.access(path, mode),
    readdir: (path: string) => path === '/proc' ? Promise.resolve(host.cloudflared ? ['123'] : []) : fs.readdir(path),
    readFile: (path: string, encoding: BufferEncoding) => path === '/proc/123/comm' ? Promise.resolve('cloudflared\n') : fs.readFile(path, encoding),
  };
});

const home = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-cli-')));
afterAll(async () => rm(home, { recursive: true, force: true }));

const cliWith = (extraEnv: Record<string, string>, ...args: string[]) =>
  spawnSync(process.execPath, [join(root, 'dist/cli.js'), ...args], {
    env: { PATH: process.env.PATH, HOME: home, CC_MCP_HOME: home, CC_MCP_CLAUDE_BIN: fakeClaude, ...extraEnv },
    encoding: 'utf8',
  });
const cli = (...args: string[]) => cliWith({}, ...args);

describe('cc-mcp CLI', () => {
  it('prints a version and help', () => {
    expect(cli('--version').stdout.trim()).toBe((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version);
    expect(cli('--help').stdout).toContain('cc-mcp token create');
    expect(cli('bogus').status).toBe(2);
  });

  it('creates, lists, rotates and revokes tokens', () => {
    const created = cli('token', 'create', '--label', 'hark', '--expires', '30d');
    expect(created.status).toBe(0);
    const token = created.stdout.trim();
    expect(token).toMatch(/^ccm_[A-Za-z0-9_-]{43}$/);
    expect(created.stderr).toContain('cannot be shown again');
    const listed = cli('token', 'list').stdout;
    expect(listed).toContain('hark');
    expect(listed).toContain('active');
    expect(listed).not.toContain(token);

    const rotated = cli('token', 'rotate', 'hark');
    expect(rotated.status).toBe(0);
    expect(rotated.stdout.trim()).not.toBe(token);
    expect(cli('token', 'list').stdout).toContain('revoked');

    expect(cli('token', 'revoke', 'hark').status).toBe(0);
    expect(cli('token', 'revoke', 'hark').status).toBe(1);
    expect(cli('token', 'create').status).toBe(1);
    expect(cli('token', 'create', '--label', 'bad/label').status).toBe(1);
  });

  it('refuses an update target or a log length that is not what it looks like', () => {
    const update = cli('update', '--to', '../../data');
    expect(update.status).toBe(1);
    expect(update.stderr).toContain('--to takes a release version');
    const logs = cli('service', 'logs', '-n', 'lots');
    expect(logs.status).toBe(1);
    expect(logs.stderr).toContain('--lines takes a positive whole number');
  });

  it('lists pending pairing requests and refuses non-interactive approval without --yes', () => {
    expect(cli('pair').stdout).toContain('no pending');
    expect(cli('pair', 'ABCD-EFGH', '--yes').status).toBe(1);
  });

  it('doctor requires Node 26 or newer', () => {
    expect(checkNodeVersion('25.9.0')).toMatchObject({ status: 'fail', detail: 'v25.9.0 (Node 26 or newer is required)' });
    expect(checkNodeVersion('26.0.0').status).toBe('ok');
    expect(checkNodeVersion('27.0.0').status).toBe('ok');
  });

  it('doctor passes with a working claude and fails without auth', async () => {
    const config = loadConfig({ CC_MCP_HOME: home, CC_MCP_CLAUDE_BIN: fakeClaude, CC_MCP_PASS_ENV: 'FAKE_CLAUDE_AUTH' });
    const good = await runDoctor(config, { env: { PATH: process.env.PATH } });
    expect(good.filter((c) => c.status === 'fail')).toEqual([]);
    expect(good.find((c) => c.name === 'claude binary')?.detail).toContain('2.1.999');
    expect(good.find((c) => c.name === 'claude auth')?.status).toBe('ok');
    expect(formatChecks(good)).toContain('✔');

    const noAuth = await runDoctor(config, { env: { PATH: process.env.PATH, FAKE_CLAUDE_AUTH: 'no' } });
    expect(noAuth.find((c) => c.name === 'claude auth')?.status).toBe('fail');

    const underService = await runDoctor(config, { env: { PATH: process.env.PATH, FAKE_CLAUDE_AUTH: 'no', CLAUDE_CODE_OAUTH_TOKEN: 'abc', CC_MCP_SERVICE: '1' } });
    expect(underService.find((c) => c.name === 'claude auth')?.detail).toContain('setup-token');
    const shellOnly = await runDoctor(config, { env: { PATH: process.env.PATH, FAKE_CLAUDE_AUTH: 'no', CLAUDE_CODE_OAUTH_TOKEN: 'abc', CC_MCP_ENV_FILE: join(home, 'no-env') } });
    expect(shellOnly.find((c) => c.name === 'claude auth')).toMatchObject({ status: 'warn', detail: expect.stringContaining('the service reads only that file') });

    const missing = await runDoctor(loadConfig({ CC_MCP_HOME: home, CC_MCP_CLAUDE_BIN: '/nonexistent/claude' }), { env: { PATH: process.env.PATH } });
    expect(missing.find((c) => c.name === 'claude binary')?.status).toBe('fail');
    expect(cli('doctor', '--json').status).toBe(0);
  });

  describe('with an invalid setting', () => {
    const brokenEnv = () => {
      const file = join(mkdtempSync(join(home, 'broken-')), 'env');
      writeFileSync(file, 'CC_MCP_PORT=eighty\nCC_MCP_PUBLIC_URL=http://cc.example.com\n');
      return { CC_MCP_ENV_FILE: file, CC_MCP_HOME: join(home, 'broken-home') };
    };

    it('doctor still runs, names every bad key and fails', () => {
      const out = cliWith(brokenEnv(), 'doctor');
      expect(out.status).toBe(1);
      expect(out.stdout).toContain('✖ config');
      expect(out.stdout).toContain('CC_MCP_PORT must be a whole number');
      expect(out.stdout).toContain('CC_MCP_PUBLIC_URL: use https://cc.example.com');
      expect(out.stdout).toContain('cc-mcp setup');
      expect(out.stdout).toContain('claude binary');
    });

    it('other commands point at setup instead of just failing', () => {
      const out = cliWith(brokenEnv(), 'serve');
      expect(out.status).toBe(1);
      expect(out.stderr).toContain('CC_MCP_PUBLIC_URL');
      expect(out.stderr).toContain('Run "cc-mcp setup" to fix it');
    });

    it('setup without a terminal names the key and file instead of writing over it', () => {
      const env = brokenEnv();
      const out = cliWith(env, 'setup', '--yes', '--no-service');
      expect(out.status).toBe(1);
      expect(out.stderr).toContain('Fix the CC_MCP_PUBLIC_URL line in');
      expect(readFileSync(env.CC_MCP_ENV_FILE, 'utf8')).toContain('CC_MCP_PUBLIC_URL=http://cc.example.com');
    });

    it('setup accepts a bare hostname and stores the normalised URL', () => {
      const file = join(mkdtempSync(join(home, 'fresh-')), 'env');
      const out = cliWith({ CC_MCP_ENV_FILE: file, CC_MCP_HOME: join(home, 'fresh-home') }, 'setup', '--yes', '--no-service', '--public-url', 'cc.aravhawk.com', '--label', 'hark');
      expect(out.status).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe('CC_MCP_PUBLIC_URL=https://cc.aravhawk.com\nCC_MCP_TRUST_PROXY=true\n');
      expect(cliWith({ CC_MCP_ENV_FILE: file }, 'setup', '--yes', '--no-service', '--public-url', 'http://cc.example.com').stderr).toContain('--public-url: use https://cc.example.com');
    });
  });

  describe('trust proxy check', () => {
    const doctor = (env: Record<string, string>, homeDir = home) =>
      runDoctor(loadConfig({ CC_MCP_HOME: home, CC_MCP_CLAUDE_BIN: fakeClaude, ...env }), { env: { PATH: process.env.PATH }, home: homeDir });
    const trust = (checks: Awaited<ReturnType<typeof doctor>>) => checks.find((c) => c.name === 'trust proxy')!;

    it('warns loudly when a public URL is configured without CC_MCP_TRUST_PROXY', async () => {
      const check = trust(await doctor({ CC_MCP_PUBLIC_URL: 'https://cc.example.com' }));
      expect(check.status).toBe('warn');
      expect(check.detail).toContain('CC_MCP_TRUST_PROXY=true');
      expect(check.detail).toContain('lock out');
    });

    it('warns when a cloudflared config exists on the host', async () => {
      const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-home-')));
      mkdirSync(join(fakeHome, '.cloudflared'));
      writeFileSync(join(fakeHome, '.cloudflared', 'config.yml'), 'tunnel: x\n');
      const check = trust(await doctor({}, fakeHome));
      expect(check.status).toBe('warn');
      expect(check.detail).toContain('cloudflared config');
    });

    it('warns about a running tunnel even without a config file', async () => {
      host.cloudflared = true;
      try {
        expect(trust(await doctor({}))).toMatchObject({ status: 'warn', detail: expect.stringContaining('cloudflared is running') });
      } finally {
        host.cloudflared = false;
      }
    });

    it('is satisfied when the proxy is trusted, and quiet when there is no tunnel', async () => {
      expect(trust(await doctor({ CC_MCP_PUBLIC_URL: 'https://cc.example.com', CC_MCP_TRUST_PROXY: 'true' })).status).toBe('ok');
      const bare = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-home-')));
      expect(trust(await doctor({}, bare)).status).toBe('ok');
    });
  });
});
