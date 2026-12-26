import { execFile } from 'node:child_process';
import { access, constants, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { arch, homedir, platform } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AuthStore } from '../auth/store.js';
import { parseConfig, type Config, type ConfigProblem } from '../config.js';
import { envFilePath, parseEnv } from '../envfile.js';
import type { ServiceBackend } from '../service/backend.js';
import { isHealthy } from '../service/health.js';
import { systemBackend, systemExec } from '../service/system.js';
import { buildChildEnv } from '../tasks/env.js';
import { appPaths, detectInstall, packageRoot, readState } from '../update/install.js';
import { compareVersions } from '../util/version.js';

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
  backend?: ServiceBackend;
  /** From parseConfig: bad settings are reported as failures instead of stopping the report. */
  problems?: ConfigProblem[];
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

export function checkNodeVersion(version: string): Check {
  const supported = Number(version.split('.')[0]) >= 26;
  return { name: 'node', status: supported ? 'ok' : 'fail', detail: supported ? `v${version}` : `v${version} (Node 26 or newer is required)` };
}

export async function runDoctor(config: Config, opts: DoctorOptions = {}): Promise<Check[]> {
  const env = opts.env ?? process.env;
  const checks: Check[] = [];
  const add = (name: string, status: Check['status'], detail: string) => checks.push({ name, status, detail });
  const childEnv = buildChildEnv(env, config.passEnv);

  for (const problem of opts.problems ?? []) {
    add('config', 'fail', `${problem.message}. Fix it in ${envFilePath(env)} or run "cc-mcp setup" to be walked through it.`);
  }

  checks.push(checkNodeVersion(process.versions.node));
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

  const envFile = envFilePath(env);
  const envText = await readFile(envFile, 'utf8').catch(() => '');
  if (childEnv.CLAUDE_CODE_OAUTH_TOKEN) {
    const shellOnly = env.CC_MCP_SERVICE !== '1' && parseEnv(envText).CLAUDE_CODE_OAUTH_TOKEN !== childEnv.CLAUDE_CODE_OAUTH_TOKEN;
    if (shellOnly) add('claude auth', 'warn', `CLAUDE_CODE_OAUTH_TOKEN is set in this shell but not in ${envFile}, and the service reads only that file: add it there (or rerun "cc-mcp setup")`);
    else add('claude auth', 'ok', 'CLAUDE_CODE_OAUTH_TOKEN is set (claude setup-token) and will be passed to tasks');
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

  const store = new AuthStore(config.dataDir);
  const tokens = await store.list().catch(() => undefined);
  const now = Date.now();
  const active = tokens?.filter((t) => !t.revoked_at && (!t.expires_at || Date.parse(t.expires_at) > now));
  if (!active) add('bearer tokens', 'fail', `Cannot read ${store.file}. Check file permissions and JSON contents.`);
  else if (active.length > 0) add('bearer tokens', 'ok', `${active.length} active`);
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

  const envStat = await stat(envFile).catch(() => undefined);
  if (!envStat) add('env file', 'ok', `none at ${envFile} (settings come from the process environment)`);
  else if (envStat.mode & 0o077) add('env file', 'warn', `${envFile} is readable by other users and may hold a Claude token: chmod 600 it`);
  else add('env file', 'ok', envFile);

  await checkService(config, opts.backend ?? systemBackend(), add);
  await checkUpdates(config, add);
  if (config.publicUrl) {
    const cloudflared = await systemExec('cloudflared', ['--version']);
    add('cloudflared', cloudflared.code === 0 ? 'ok' : 'warn', cloudflared.code === 0 ? cloudflared.stdout.trim().split('\n')[0]! : 'not found on this host (fine if the tunnel runs elsewhere; otherwise see docs/deploy-pi.md)');
  }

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

type Add = (name: string, status: Check['status'], detail: string) => void;

async function checkService(config: Config, backend: ServiceBackend, add: Add): Promise<void> {
  const status = await backend.status().catch(() => undefined);
  if (!status?.installed) return add('service', 'warn', 'not installed: run "cc-mcp service install" (or "cc-mcp setup") so it starts at boot');
  if (!status.active) return add('service', 'fail', 'installed but not running: see "cc-mcp service logs"');
  if (!(await isHealthy(config))) return add('service', 'fail', `running (pid ${status.pid}) but /healthz is not answering on ${config.host}:${config.port}: see "cc-mcp service logs"`);
  if (status.linger === false) return add('service', 'warn', 'running, but without linger it stops at logout and will not start at boot: sudo loginctl enable-linger $USER');
  add('service', 'ok', `${status.manager}, running${status.pid ? `, pid ${status.pid}` : ''}, starts at boot`);
}

async function checkUpdates(config: Config, add: Add): Promise<void> {
  if (!config.autoUpdate) return add('auto-update', 'ok', 'off (CC_MCP_AUTO_UPDATE=false)');
  const paths = appPaths(config.home);
  const state = await readState(paths).catch(() => undefined);
  if (!state) return add('auto-update', 'fail', `Cannot read ${paths.state}. Check file permissions and JSON contents.`);
  const install = state.install ?? (await detectInstall(packageRoot(), systemExec));
  if (install.kind === 'unknown') return add('auto-update', 'warn', 'this install is neither an npm global install nor a git checkout with an origin, so it cannot update itself');
  if (install.kind === 'git' && (await systemExec('pnpm', ['--version'])).code !== 0) return add('auto-update', 'warn', 'installed from source, but pnpm was not found and source updates need it: run "corepack enable"');
  const how = install.kind === 'npm' ? 'npm release with provenance check' : 'git tags on origin';
  if (state.failed) return add('auto-update', 'warn', `${state.failed.version} failed its health check on ${state.failed.at} and was rolled back (${state.failed.reason})`);
  add('auto-update', 'ok', config.pinVersion ? `pinned to ${config.pinVersion}` : `on, ${how}`);
}

export function formatChecks(checks: Check[]): string {
  const icon = { ok: '✔', warn: '!', fail: '✖' } as const;
  return checks.map((c) => `${icon[c.status]} ${c.name.padEnd(16)} ${c.detail}`).join('\n');
}

export async function doctorCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { live: { type: 'boolean' }, json: { type: 'boolean' } } });
  const { config, problems } = parseConfig(process.env);
  const checks = await runDoctor(config, { live: values.live, problems });
  process.stdout.write((values.json ? JSON.stringify(checks, null, 2) : formatChecks(checks)) + '\n');
  if (checks.some((c) => c.status === 'fail')) process.exit(1);
}
