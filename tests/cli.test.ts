import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { formatChecks, runDoctor } from '../src/doctor.js';
import { fakeClaude, root } from './helpers.js';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-cli-')));
afterAll(async () => rm(home, { recursive: true, force: true }));

const cli = (...args: string[]) =>
  spawnSync(process.execPath, [join(root, 'dist/cli.js'), ...args], {
    env: { PATH: process.env.PATH, HOME: home, CC_MCP_HOME: home, CC_MCP_CLAUDE_BIN: fakeClaude },
    encoding: 'utf8',
  });

describe('cc-mcp CLI', () => {
  it('prints a version and help', () => {
    expect(cli('--version').stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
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

  it('lists pending pairing requests and refuses non-interactive approval without --yes', () => {
    expect(cli('pair').stdout).toContain('no pending');
    expect(cli('pair', 'ABCD-EFGH', '--yes').status).toBe(1);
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

    const withToken = await runDoctor(config, { env: { PATH: process.env.PATH, FAKE_CLAUDE_AUTH: 'no', CLAUDE_CODE_OAUTH_TOKEN: 'abc' } });
    expect(withToken.find((c) => c.name === 'claude auth')?.detail).toContain('setup-token');

    const missing = await runDoctor(loadConfig({ CC_MCP_HOME: home, CC_MCP_CLAUDE_BIN: '/nonexistent/claude' }), { env: { PATH: process.env.PATH } });
    expect(missing.find((c) => c.name === 'claude binary')?.status).toBe('fail');
    expect(cli('doctor', '--json').status).toBe(0);
  });

  it('warns about public exposure without a trusted proxy', async () => {
    const config = loadConfig({ CC_MCP_HOME: home, CC_MCP_CLAUDE_BIN: fakeClaude, CC_MCP_PUBLIC_URL: 'https://cc.example.com' });
    const checks = await runDoctor(config, { env: { PATH: process.env.PATH } });
    expect(checks.find((c) => c.name === 'trusted proxy')?.status).toBe('warn');
  });
});
