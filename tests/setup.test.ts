import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSetup, type Prompter } from '../src/commands/setup.js';
import { AuthStore } from '../src/auth/store.js';
import { loadConfig } from '../src/config.js';
import type { ServiceBackend, ServiceStatus } from '../src/service/backend.js';
import { fakeClaude } from './helpers.js';

let health: Server;
let healthPort = 0;
beforeAll(async () => {
  health = createServer((_req, res) => res.end('{"status":"ok"}'));
  await new Promise<void>((resolve) => health.listen(0, '127.0.0.1', resolve));
  healthPort = (health.address() as { port: number }).port;
});
afterAll(() => void health.close());

function machine(extraEnv: Record<string, string> = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-setup-')));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    CC_MCP_HOME: join(home, 'cc'),
    CC_MCP_ENV_FILE: join(home, 'env'),
    CC_MCP_CLAUDE_BIN: fakeClaude,
    CC_MCP_PASS_ENV: 'FAKE_CLAUDE_AUTH',
    CC_MCP_PORT: String(healthPort),
    ...extraEnv,
  };
  const installed: string[] = [];
  const status: ServiceStatus = { manager: 'systemd', definition: join(home, 'unit'), installed: true, active: true, enabled: true, linger: true };
  const backend: ServiceBackend = {
    manager: 'systemd',
    install: async (spec) => (installed.push(spec.entry), { definition: status.definition, notes: [] }),
    uninstall: async () => undefined,
    status: async () => status,
    restart: async () => undefined,
    logs: async () => 0,
  };
  const lines: string[] = [];
  const answers: string[] = [];
  const prompt: Prompter = { ask: async (_q, fallback = '') => answers.shift() ?? fallback };
  return { home, env, backend, installed, lines, answers, deps: { out: (l: string) => void lines.push(l), prompt, backend, env, healthTimeoutMs: 50 } };
}

describe('cc-mcp setup', () => {
  it('goes from nothing to a configured, installed service', async () => {
    const m = machine();
    const ok = await runSetup({ publicUrl: 'https://cc.example.com', label: 'hark', installService: true, yes: true }, m.deps);
    const text = m.lines.join('\n');

    expect(readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8')).toBe('CC_MCP_PUBLIC_URL=https://cc.example.com\nCC_MCP_TRUST_PROXY=true\n');
    expect(statSync(m.env.CC_MCP_ENV_FILE!).mode & 0o777).toBe(0o600);
    const config = loadConfig(m.env);
    const tokens = await new AuthStore(config.dataDir).list();
    expect(tokens.map((t) => t.label)).toEqual(['hark']);
    expect(text).toMatch(/ccm_[A-Za-z0-9_-]{43}/);
    expect(m.installed).toEqual([join(config.home, 'app', 'current', 'dist', 'cli.js')]);
    expect(existsSync(join(config.home, 'app', 'current', 'dist', 'cli.js'))).toBe(true);
    expect(text).toContain('cloudflared tunnel route dns cc-mcp cc.example.com');
    expect(text).toContain('CC_MCP_TRUST_PROXY=true is already set');
    expect(text).toContain('https://cc.example.com/mcp');
    expect(ok).toBe(true);
  });

  it('is safe to rerun: keeps existing tokens and settings', async () => {
    const m = machine();
    const opts = { publicUrl: 'https://cc.example.com', label: 'hark', installService: false, yes: true };
    await runSetup(opts, m.deps);
    m.lines.length = 0;
    await runSetup(opts, m.deps);
    expect(m.lines.join('\n')).toContain('1 token(s) already exist');
    expect(await new AuthStore(loadConfig(m.env).dataDir).list()).toHaveLength(1);
  });

  it('stops with the reason when Claude Code is not signed in and there is nobody to ask', async () => {
    const m = machine({ FAKE_CLAUDE_AUTH: 'no' });
    await expect(runSetup({ installService: false, yes: true }, m.deps)).rejects.toThrow(/not authenticated/);
  });

  it('waits for the operator to sign in, then continues', async () => {
    const m = machine({ FAKE_CLAUDE_AUTH: 'no' });
    m.deps.prompt = { ask: async (_q, fallback = '') => (delete m.env.FAKE_CLAUDE_AUTH, fallback) };
    await runSetup({ installService: false, yes: false, publicUrl: '' }, m.deps);
    expect(m.lines.join('\n')).toContain('✔ claude auth');
  });

  it('asks interactively for the public URL and token name', async () => {
    const m = machine();
    m.answers.push('https://tunnel.example.org', 'laptop');
    await runSetup({ installService: false, yes: false }, m.deps);
    expect(readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8')).toContain('CC_MCP_PUBLIC_URL=https://tunnel.example.org');
    expect((await new AuthStore(loadConfig(m.env).dataDir).list())[0]!.label).toBe('laptop');
  });
});
