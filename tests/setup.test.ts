import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSetup, type Prompter } from '../src/commands/setup.js';
import { AuthStore } from '../src/auth/store.js';
import { parseEnv } from '../src/envfile.js';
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

const envText = (m: ReturnType<typeof machine>) => (existsSync(m.env.CC_MCP_ENV_FILE!) ? readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8') : '');

describe('cc-mcp setup input validation', () => {

  it('normalises a bare hostname and writes https://host', async () => {
    const m = machine();
    m.answers.push('cc.aravhawk.com');
    await runSetup({ installService: false, yes: false, label: 'hark' }, m.deps);
    expect(envText(m)).toBe(`CC_MCP_PUBLIC_URL=https://cc.aravhawk.com\nCC_MCP_TRUST_PROXY=true\nCC_MCP_PORT=${healthPort}\n`);
    expect(m.lines.join('\n')).toContain('using https://cc.aravhawk.com');
  });

  it('re-prompts on a bad address and writes nothing until it gets a good one', async () => {
    const m = machine();
    m.answers.push('http://cc.example.com', 'cc example.com', 'https://cc.example.com/mcp/');
    await runSetup({ installService: false, yes: false, label: 'hark' }, m.deps);
    const text = m.lines.join('\n');
    expect(text).toContain('use https://cc.example.com');
    expect(text).toContain('cannot contain spaces');
    expect(envText(m)).toContain('CC_MCP_PUBLIC_URL=https://cc.example.com\n');
    expect(envText(m)).not.toContain('http://');
  });

  it('lets a blank answer skip the public address', async () => {
    const m = machine();
    m.answers.push('nonsense with spaces', '');
    await runSetup({ installService: false, yes: false, label: 'hark' }, m.deps);
    expect(envText(m)).toBe(`CC_MCP_PORT=${healthPort}\n`);
    expect(m.lines.join('\n')).toContain('Cloudflare Tunnel\n  skipped: no public URL');
  });

  it('rejects bad flags before writing or creating anything', async () => {
    for (const opts of [{ publicUrl: 'http://cc.example.com' }, { label: 'bad/label' }, { expires: 'soon' }]) {
      const m = machine();
      await expect(runSetup({ installService: false, yes: true, ...opts }, m.deps)).rejects.toThrow(/--(public-url|label|expires)/);
      expect(envText(m)).toBe('');
      expect(await new AuthStore(loadConfig(m.env).dataDir).list()).toEqual([]);
    }
  });

  it('re-prompts for a token name that the store would refuse', async () => {
    const m = machine();
    m.answers.push('', '', 'my/laptop', 'my laptop');
    await runSetup({ installService: false, yes: false }, m.deps);
    expect(m.lines.join('\n')).toContain('use 1-64 characters');
    expect((await new AuthStore(loadConfig(m.env).dataDir).list())[0]!.label).toBe('my laptop');
  });
});

describe('cc-mcp setup with a broken env file', () => {
  const broken = (content: string) => {
    const m = machine();
    writeFileSync(m.env.CC_MCP_ENV_FILE!, content, { mode: 0o600 });
    Object.assign(m.env, parseEnv(content));
    return m;
  };

  it('a value saved by an older run, such as a bare hostname, is accepted as is', async () => {
    const m = broken('CC_MCP_PUBLIC_URL=cc.aravhawk.com\n');
    expect(await runSetup({ installService: false, yes: true, label: 'hark' }, m.deps)).toBe(true);
    expect(m.lines.join('\n')).not.toContain('✖ CC_MCP_PUBLIC_URL');
  });

  it('shows which key is bad and fixes it in place, keeping the rest of the file', async () => {
    const m = broken('# mine\nCC_MCP_PUBLIC_URL=http://cc.example.com\nCC_MCP_MAX_CONCURRENT=3\n');
    m.answers.push('cc.aravhawk.com');
    await runSetup({ installService: false, yes: false, label: 'hark' }, m.deps);
    const text = m.lines.join('\n');
    expect(text).toContain('Your configuration has a problem');
    expect(text).toContain('CC_MCP_PUBLIC_URL: use https://cc.example.com');
    expect(text).toContain('fixed CC_MCP_PUBLIC_URL');
    expect(readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8')).toBe(`# mine\nCC_MCP_PUBLIC_URL=https://cc.aravhawk.com\nCC_MCP_MAX_CONCURRENT=3\nCC_MCP_TRUST_PROXY=true\nCC_MCP_PORT=${healthPort}\n`);
  });

  it('keeps asking while the replacement is still invalid, and a blank answer removes the line', async () => {
    const m = broken('CC_MCP_PORT=eighty\nCC_MCP_TRUST_PROXY=maybe\n');
    m.answers.push('99999', '8787', '');
    await runSetup({ installService: false, yes: false, label: 'hark' }, m.deps);
    const text = m.lines.join('\n');
    expect(text).toContain('CC_MCP_PORT must be a whole number between 0 and 65535 (got "99999")');
    expect(readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8')).toBe('CC_MCP_PORT=8787\n');
    expect(text).toContain('removed CC_MCP_TRUST_PROXY');
  });

  it('without a terminal it stops and names the key and the file, changing nothing', async () => {
    const m = broken('CC_MCP_PORT=eighty\n');
    await expect(runSetup({ installService: false, yes: true }, m.deps)).rejects.toThrow(/Fix the CC_MCP_PORT line in .*env/);
    expect(readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8')).toBe('CC_MCP_PORT=eighty\n');
  });

  it('--public-url replaces a bad saved address even without a terminal', async () => {
    const m = broken('CC_MCP_PUBLIC_URL=http://cc.example.com\n');
    expect(await runSetup({ installService: false, yes: true, label: 'hark', publicUrl: 'cc.aravhawk.com' }, m.deps)).toBe(true);
    expect(readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8')).toBe(`CC_MCP_PUBLIC_URL=https://cc.aravhawk.com\nCC_MCP_TRUST_PROXY=true\nCC_MCP_PORT=${healthPort}\n`);
  });

  it('a bad value that comes from the real environment is reported as such, not rewritten into the file', async () => {
    const m = machine({ CC_MCP_MAX_EFFORT: 'extreme' });
    await expect(runSetup({ installService: false, yes: false }, m.deps)).rejects.toThrow(/set in the environment, not in/);
  });
});

describe('cc-mcp setup', () => {
  it('goes from nothing to a configured, installed service', async () => {
    const m = machine();
    const ok = await runSetup({ publicUrl: 'https://cc.example.com', label: 'hark', installService: true, yes: true }, m.deps);
    const text = m.lines.join('\n');

    expect(readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8')).toBe(`CC_MCP_PUBLIC_URL=https://cc.example.com\nCC_MCP_TRUST_PROXY=true\nCC_MCP_PORT=${healthPort}\n`);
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
    expect(m.lines.join('\n')).toContain('1 active token(s) already exist');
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
    m.answers.push('https://tunnel.example.org', '', 'laptop');
    await runSetup({ installService: false, yes: false }, m.deps);
    expect(readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8')).toContain('CC_MCP_PUBLIC_URL=https://tunnel.example.org');
    expect((await new AuthStore(loadConfig(m.env).dataDir).list())[0]!.label).toBe('laptop');
  });
});

describe('cc-mcp setup and what the service will see', () => {
  it('writes the public address to the file even when this shell already exports it', async () => {
    const m = machine({ CC_MCP_PUBLIC_URL: 'https://cc.example.com', CC_MCP_TRUST_PROXY: 'true' });
    await runSetup({ installService: false, yes: true, label: 'hark' }, m.deps);
    expect(readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8')).toBe(`CC_MCP_PUBLIC_URL=https://cc.example.com\nCC_MCP_TRUST_PROXY=true\nCC_MCP_PORT=${healthPort}\n`);
  });

  it('offers to save a Claude token that only this shell has, so the service can authenticate', async () => {
    const token = ['sk', 'ant', 'oat01', 'x'.repeat(20)].join('-');
    const m = machine({ CLAUDE_CODE_OAUTH_TOKEN: token });
    m.answers.push('', 'hark', '');
    await runSetup({ installService: true, yes: false }, m.deps);
    expect(parseEnv(readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8')).CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
    expect(statSync(m.env.CC_MCP_ENV_FILE!).mode & 0o777).toBe(0o600);
    expect(m.lines.join('\n')).toContain('saved CLAUDE_CODE_OAUTH_TOKEN');
  });

  it('without a terminal it names shell-only settings instead of writing secrets', async () => {
    const m = machine({ CLAUDE_CODE_OAUTH_TOKEN: 'secret-from-profile', CC_MCP_MAX_CONCURRENT: '1' });
    await runSetup({ installService: true, yes: true, label: 'hark' }, m.deps);
    expect(envText(m)).not.toContain('secret-from-profile');
    const warning = m.lines.find((l) => l.includes('service will not see them'));
    expect(warning).toContain('CC_MCP_MAX_CONCURRENT');
    expect(warning).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(warning).not.toContain('CC_MCP_ENV_FILE');
  });

  it('creates a token when the only existing ones have expired', async () => {
    const m = machine();
    const store = new AuthStore(loadConfig(m.env).dataDir);
    await store.createToken('old', { expiresInMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    await runSetup({ installService: false, yes: true, label: 'hark' }, m.deps);
    expect((await store.list()).map((t) => t.label)).toEqual(['old', 'hark']);
  });

  it('says why no token is needed when OAuth is on', async () => {
    const m = machine({ CC_MCP_OAUTH: 'true', CC_MCP_PUBLIC_URL: 'cc.example.com' });
    await runSetup({ installService: false, yes: true }, m.deps);
    expect(m.lines.join('\n')).toContain('OAuth is on');
    expect(await new AuthStore(loadConfig(m.env).dataDir).list()).toEqual([]);
  });
});

describe('cc-mcp setup port', () => {
  const taken = (...busy: number[]) => async (port: number) => (busy.includes(port) ? { ok: false as const, reason: `port ${port} is already in use on 127.0.0.1` } : { ok: true as const });
  const noPortEnv = (extra: Record<string, string> = {}) => {
    const m = machine(extra);
    if (!extra.CC_MCP_PORT) delete m.env.CC_MCP_PORT;
    return m;
  };

  it('checks only the explicit port even if the saved port is the last port and busy', async ({ onTestFinished }) => {
    const m = machine({ CC_MCP_PORT: '65535' });
    onTestFinished(() => rmSync(m.home, { recursive: true, force: true }));
    m.backend.status = async () => ({ manager: 'systemd', definition: 'unit', installed: false, active: false, enabled: false });
    const probes: number[] = [];
    const checkPort = async (port: number) => {
      probes.push(port);
      return taken(65535)(port);
    };
    await runSetup({ installService: false, yes: true, port: '9200' }, { ...m.deps, checkPort });
    expect(probes).toEqual([9200]);
    expect(envText(m)).toBe('CC_MCP_PORT=9200\n');
  });

  it('repairs an invalid stored port with --port only after checking availability', async ({ onTestFinished }) => {
    const m = machine({ CC_MCP_PORT: 'broken' });
    onTestFinished(() => rmSync(m.home, { recursive: true, force: true }));
    writeFileSync(m.env.CC_MCP_ENV_FILE!, 'CC_MCP_PORT=broken\n');
    const opts = { installService: false, yes: true, port: '9200' };
    await expect(runSetup(opts, { ...m.deps, checkPort: taken(9200) })).rejects.toThrow(/--port: port 9200 is already in use/);
    expect(envText(m)).toBe('CC_MCP_PORT=broken\n');
    await runSetup(opts, { ...m.deps, checkPort: taken() });
    expect(envText(m)).toBe('CC_MCP_PORT=9200\n');
  });

  it('uses the selected default port even when it needs no file entry', async ({ onTestFinished }) => {
    const m = machine({ CC_MCP_PORT: '9000' });
    onTestFinished(() => rmSync(m.home, { recursive: true, force: true }));
    await runSetup({ installService: false, yes: true, port: '8787' }, { ...m.deps, checkPort: taken() });
    expect(envText(m)).toBe('');
    expect(m.lines.join('\n')).toContain('http://127.0.0.1:8787/mcp');
  });

  it('prints usable IPv6 URLs for local clients and tunnel ingress', async ({ onTestFinished }) => {
    const m = machine({ CC_MCP_HOST: '::1', CC_MCP_PORT: '9200' });
    onTestFinished(() => rmSync(m.home, { recursive: true, force: true }));
    const opts = { installService: false, yes: true };
    await runSetup(opts, m.deps);
    expect(m.lines.join('\n')).toContain('http://[::1]:9200/mcp');
    await runSetup({ ...opts, publicUrl: 'cc.example.com' }, m.deps);
    expect(m.lines.join('\n')).toContain('# ingress: cc.example.com -> http://[::1]:9200');
  });

  it('suggests the default when it is free, so Enter accepts it, and keeps it out of the file', async () => {
    const m = noPortEnv();
    const asked: string[] = [];
    m.deps.prompt = { ask: async (q, fallback = '') => (asked.push(`${q} [${fallback}]`), fallback) };
    await runSetup({ installService: false, yes: false, label: 'hark' }, { ...m.deps, checkPort: taken() });
    expect(asked.find((q) => q.startsWith('Port'))).toMatch(/\[8787\]$/);
    expect(envText(m)).toBe('');
  });

  it('suggests the next free port when the default is taken, and saves what is accepted', async () => {
    const m = noPortEnv();
    m.backend.status = async () => ({ manager: 'systemd', definition: 'unit', installed: false, active: false, enabled: false });
    const asked: string[] = [];
    m.deps.prompt = { ask: async (q, fallback = '') => (asked.push(`${q} [${fallback}]`), fallback) };
    await runSetup({ installService: false, yes: false, label: 'hark' }, { ...m.deps, checkPort: taken(8787, 8788) });
    expect(asked.find((q) => q.startsWith('Port'))).toMatch(/\[8789\]$/);
    expect(m.lines.join('\n')).toContain('port 8787 is taken on this machine; suggesting 8789');
    expect(envText(m)).toBe('CC_MCP_PORT=8789\n');
  });

  it('re-prompts for a port that is out of range, not a number or in use', async () => {
    const m = noPortEnv();
    m.answers.push('', '99999', 'abc', '9000', '9001');
    await runSetup({ installService: false, yes: false, label: 'hark' }, { ...m.deps, checkPort: taken(9000) });
    const text = m.lines.join('\n');
    expect(text.match(/a port is a whole number from 1 to 65535/g)).toHaveLength(2);
    expect(text).toContain('port 9000 is already in use on 127.0.0.1');
    expect(envText(m)).toBe('CC_MCP_PORT=9001\n');
  });

  it('makes the service check, the tunnel instructions and the config use the chosen port', async () => {
    const m = noPortEnv();
    m.answers.push('cc.example.com', '9123');
    await runSetup({ installService: true, yes: false, label: 'hark' }, { ...m.deps, checkPort: taken() });
    const text = m.lines.join('\n');
    expect(text).toContain('# ingress: cc.example.com -> http://127.0.0.1:9123');
    expect(readFileSync(m.env.CC_MCP_ENV_FILE!, 'utf8')).toContain('CC_MCP_PORT=9123\n');
    expect(loadConfig(m.env).port).toBe(9123);
    expect(text).toMatch(/9123/);
  });

  it('--port skips the question, and a bad or busy one stops before anything is written', async () => {
    const m = noPortEnv();
    await runSetup({ installService: false, yes: true, label: 'hark', port: '9200' }, { ...m.deps, checkPort: taken() });
    expect(envText(m)).toBe('CC_MCP_PORT=9200\n');
    const bad = noPortEnv();
    await expect(runSetup({ installService: false, yes: true, label: 'hark', port: '70000' }, { ...bad.deps, checkPort: taken() })).rejects.toThrow(/--port: a port is a whole number/);
    await expect(runSetup({ installService: false, yes: true, label: 'hark', port: '9200' }, { ...bad.deps, checkPort: taken(9200) })).rejects.toThrow(/--port: port 9200 is already in use/);
    expect(envText(bad)).toBe('');
  });

  it('without a terminal it moves off a taken default instead of failing', async () => {
    const m = noPortEnv();
    m.backend.status = async () => ({ manager: 'systemd', definition: 'unit', installed: false, active: false, enabled: false });
    await runSetup({ installService: false, yes: true, label: 'hark' }, { ...m.deps, checkPort: taken(8787) });
    expect(envText(m)).toBe('CC_MCP_PORT=8788\n');
  });

  it('keeps the port its own running service already holds', async () => {
    const m = noPortEnv({ CC_MCP_PORT: '9300' });
    const asked: string[] = [];
    m.deps.prompt = { ask: async (q, fallback = '') => (asked.push(`${q} [${fallback}]`), fallback) };
    await runSetup({ installService: false, yes: false, label: 'hark' }, { ...m.deps, checkPort: taken(9300) });
    expect(asked.find((q) => q.startsWith('Port'))).toMatch(/\[9300\]$/);
    expect(envText(m)).toBe('CC_MCP_PORT=9300\n');
  });
});
