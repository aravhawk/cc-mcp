import { execFile } from 'node:child_process';
import { access, constants, mkdir, readdir, readFile } from 'node:fs/promises';
import { arch, homedir, platform } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AuthStore } from '../auth/store.js';
import { loadConfig, type Config } from '../config.js';
import { buildChildEnv } from '../tasks/env.js';

const MIN_CLAUDE_VERSION = '2.1.0';

export interface Check {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

export interface DoctorOptions {
  live?: boolean;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function run(bin: string, args: string[], env: Record<string, string>, opts: { timeout?: number; input?: string } = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(bin, args, { env, timeout: opts.timeout ?? 15_000, maxBuffer: 4_000_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 127) : 0;
      resolve({ code, stdout, stderr });
    });
    child.stdin?.end(opts.input ?? '');
  });
}

const exists = (path: string) => access(path).then(() => true, () => false);

async function cloudflaredRunning(): Promise<boolean> {
  try {
    for (const entry of await readdir('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const comm = await readFile(`/proc/${entry}/comm`, 'utf8').catch(() => '');
      if (comm.trim() === 'cloudflared') return true;
    }
  } catch {
    /* no /proc on this platform */
  }
  return false;
}

/** Signs that traffic reaches cc-mcp through a tunnel, which makes CC_MCP_TRUST_PROXY mandatory. */
async function tunnelSignals(config: Config, home: string): Promise<string[]> {
  const signals: string[] = [];
  if (config.publicUrl) signals.push('CC_MCP_PUBLIC_URL is set');
  if ((await exists(join(home, '.cloudflared', 'config.yml'))) || (await exists('/etc/cloudflared/config.yml'))) signals.push('a cloudflared config exists on this host');
  if (await cloudflaredRunning()) signals.push('cloudflared is running on this host');
  return signals;
}

export async function runDoctor(config: Config, opts: DoctorOptions = {}): Promise<Check[]> {
  const env = opts.env ?? process.env;
  const checks: Check[] = [];
  const add = (name: string, status: Check['status'], detail: string) => checks.push({ name, status, detail });
  const childEnv = buildChildEnv(env, config.passEnv);

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add('node', nodeMajor >= 22 ? 'ok' : 'fail', `v${process.versions.node}${nodeMajor >= 22 ? '' : ' (Node 22 or newer is required)'}`);
  add('platform', 'ok', `${platform()} ${arch()}`);

  const version = await run(config.claudeBin, ['--version'], childEnv);
  const claudeOk = version.code === 0;
  if (!claudeOk) {
    add('claude binary', 'fail', `"${config.claudeBin} --version" failed. Install Claude Code or set CC_MCP_CLAUDE_BIN.`);
  } else {
    const v = /(\d+\.\d+\.\d+)/.exec(version.stdout)?.[1];
    const tooOld = v !== undefined && compareVersions(v, MIN_CLAUDE_VERSION) < 0;
    add('claude binary', tooOld ? 'warn' : 'ok', `${version.stdout.trim()}${tooOld ? ` (developed against >= ${MIN_CLAUDE_VERSION})` : ''}`);
  }

  if (childEnv.CLAUDE_CODE_OAUTH_TOKEN) {
    add('claude auth', 'ok', 'CLAUDE_CODE_OAUTH_TOKEN is set (claude setup-token) and will be passed to tasks');
  } else if (claudeOk) {
    const auth = await run(config.claudeBin, ['auth', 'status'], childEnv);
    if (auth.code === 0) add('claude auth', 'ok', 'logged in via claude login');
    else add('claude auth', 'fail', 'not authenticated: run "claude login" as this user, or set CLAUDE_CODE_OAUTH_TOKEN from "claude setup-token"');
  }
  if (env.ANTHROPIC_API_KEY) {
    const passed = config.passEnv.includes('ANTHROPIC_API_KEY');
    add('ANTHROPIC_API_KEY', passed ? 'warn' : 'ok', passed ? 'passed to tasks: usage bills the API key, not your subscription' : 'set in this shell but not passed to tasks');
  }

  for (const [name, dir] of [['data dir', config.dataDir], ['research dir', config.researchDir]] as const) {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await access(dir, constants.W_OK);
      add(name, 'ok', dir);
    } catch {
      add(name, 'fail', `${dir} is not writable`);
    }
  }

  const now = Date.now();
  const active = (await new AuthStore(config.dataDir).list()).filter((t) => !t.revoked_at && (!t.expires_at || Date.parse(t.expires_at) > now));
  if (active.length > 0) add('bearer tokens', 'ok', `${active.length} active`);
  else if (config.oauth) add('bearer tokens', 'ok', 'none (OAuth pairing is enabled)');
  else add('bearer tokens', 'warn', 'none yet: run "cc-mcp token create --label <client>"');

  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(config.host);
  add('bind address', loopback ? 'ok' : 'warn', loopback ? `${config.host}:${config.port}` : `${config.host}: bind to 127.0.0.1 and let cloudflared connect locally`);
  add('public url', config.publicUrl ? 'ok' : 'warn', config.publicUrl ?? 'CC_MCP_PUBLIC_URL not set: only localhost Host headers are accepted');

  const signals = await tunnelSignals(config, opts.home ?? homedir());
  if (config.trustProxy) add('trust proxy', 'ok', 'CF-Connecting-IP is honoured from loopback peers');
  else if (signals.length > 0) {
    add('trust proxy', 'warn', `looks like a tunnel setup (${signals.join('; ')}) but CC_MCP_TRUST_PROXY is not true. Every visitor will share the address 127.0.0.1, so one attacker can lock out your own client. Set CC_MCP_TRUST_PROXY=true.`);
  } else add('trust proxy', 'ok', 'off (no tunnel detected)');

  const broad = config.allowedRoots.filter((r) => r === '/' || r === (opts.home ?? homedir()));
  add('allowed roots', broad.length ? 'warn' : 'ok', config.allowedRoots.length ? (broad.length ? `too broad: ${broad.join(', ')}` : config.allowedRoots.join(', ')) : 'none (research mode only)');
  if (config.repoUrlHosts.length) add('repo_url', 'warn', `enabled for ${config.repoUrlHosts.join(', ')}`);

  if (opts.live && claudeOk) {
    const started = Date.now();
    const live = await run(config.claudeBin, ['-p', '--output-format', 'json', '--model', config.defaultModel, '--effort', 'low', '--tools', ''], childEnv, {
      timeout: 120_000,
      input: 'Reply with exactly: OK',
    });
    const passed = live.code === 0 && live.stdout.includes('OK');
    add('live prompt', passed ? 'ok' : 'fail', passed ? `replied in ${((Date.now() - started) / 1000).toFixed(1)}s` : ((live.stderr || live.stdout).trim().slice(0, 300) || `exit code ${live.code}`));
  }
  return checks;
}

export function formatChecks(checks: Check[]): string {
  const icon = { ok: '✔', warn: '!', fail: '✖' } as const;
  return checks.map((c) => `${icon[c.status]} ${c.name.padEnd(16)} ${c.detail}`).join('\n');
}

export async function doctorCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { live: { type: 'boolean' }, json: { type: 'boolean' } } });
  const checks = await runDoctor(loadConfig(), { live: values.live });
  process.stdout.write((values.json ? JSON.stringify(checks, null, 2) : formatChecks(checks)) + '\n');
  if (checks.some((c) => c.status === 'fail')) process.exit(1);
}
