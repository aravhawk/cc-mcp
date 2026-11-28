import { execFile } from 'node:child_process';
import { access, constants, mkdir } from 'node:fs/promises';
import { arch, homedir, platform } from 'node:os';
import { join } from 'node:path';
import { AuthStore } from './auth/store.js';
import type { Config } from './config.js';
import { buildChildEnv } from './tasks/env.js';

export const MIN_CLAUDE_VERSION = '2.1.0';

export type CheckStatus = 'ok' | 'warn' | 'fail';
export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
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

async function run(bin: string, args: string[], env: Record<string, string>, timeout = 15_000, input?: string) {
  return await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(bin, args, { env, timeout, maxBuffer: 4_000_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((err as unknown as { code: number }).code) : 127) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) + (err && code === 127 ? err.message : '') });
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

export async function runDoctor(config: Config, opts: { live?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<Check[]> {
  const env = opts.env ?? process.env;
  const checks: Check[] = [];
  const add = (name: string, status: CheckStatus, detail: string) => checks.push({ name, status, detail });
  const childEnv = buildChildEnv(env, config.passEnv);

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add('node', nodeMajor >= 22 ? 'ok' : 'fail', `v${process.versions.node}${nodeMajor >= 22 ? '' : ' (Node 22 or newer is required)'}`);
  add('platform', 'ok', `${platform()} ${arch()}${arch() === 'arm64' ? ' (Raspberry Pi 5 / arm64 is supported)' : ''}`);

  const version = await run(config.claudeBin, ['--version'], childEnv);
  let claudeOk = false;
  if (version.code !== 0) {
    add('claude binary', 'fail', `"${config.claudeBin} --version" failed. Install Claude Code (npm i -g @anthropic-ai/claude-code or the native installer) or set CC_MCP_CLAUDE_BIN.`);
  } else {
    claudeOk = true;
    const v = /(\d+\.\d+\.\d+)/.exec(version.stdout)?.[1] ?? 'unknown';
    const tooOld = v !== 'unknown' && compareVersions(v, MIN_CLAUDE_VERSION) < 0;
    add('claude binary', tooOld ? 'warn' : 'ok', `${version.stdout.trim()}${tooOld ? ` (developed against >= ${MIN_CLAUDE_VERSION}; upgrade recommended)` : ''}`);
  }

  if (childEnv.CLAUDE_CODE_OAUTH_TOKEN) {
    add('claude auth', 'ok', 'CLAUDE_CODE_OAUTH_TOKEN is set (claude setup-token); it will be passed to tasks');
  } else if (claudeOk) {
    const auth = await run(config.claudeBin, ['auth', 'status'], childEnv);
    if (auth.code === 0) add('claude auth', 'ok', 'logged in via claude login');
    else add('claude auth', 'fail', 'not authenticated. Run "claude login" as this user, or create a long-lived token with "claude setup-token" and export CLAUDE_CODE_OAUTH_TOKEN.');
  } else {
    add('claude auth', 'warn', 'skipped (claude binary missing)');
  }
  if (env.ANTHROPIC_API_KEY) {
    add(
      'ANTHROPIC_API_KEY',
      config.passEnv.includes('ANTHROPIC_API_KEY') ? 'warn' : 'ok',
      config.passEnv.includes('ANTHROPIC_API_KEY')
        ? 'passed to tasks via CC_MCP_PASS_ENV: usage will be billed to the API key instead of your subscription'
        : 'set in this shell but NOT passed to tasks (subscription auth is used)',
    );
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

  const tokens = (await new AuthStore(join(config.dataDir, 'state')).list()).filter(
    (t) => !t.revoked_at && (!t.expires_at || Date.parse(t.expires_at) > Date.now()),
  );
  if (tokens.length > 0) add('bearer tokens', 'ok', `${tokens.length} active`);
  else add('bearer tokens', config.oauth ? 'ok' : 'warn', config.oauth ? 'none (OAuth pairing is enabled)' : 'none yet: run "cc-mcp token create --label <client>"');

  if (config.host !== '127.0.0.1' && config.host !== 'localhost' && config.host !== '::1') {
    add('bind address', 'warn', `listening on ${config.host}; bind to 127.0.0.1 and let cloudflared connect locally`);
  } else {
    add('bind address', 'ok', `${config.host}:${config.port}`);
  }
  if (config.publicUrl) {
    add('public url', config.publicUrl.startsWith('https://') ? 'ok' : 'warn', config.publicUrl);
    add('trusted proxy', config.trustProxy ? 'ok' : 'warn', config.trustProxy ? 'CF-Connecting-IP is honoured (loopback peers only)' : 'CC_MCP_TRUST_PROXY is off: every tunnel request appears to come from 127.0.0.1, so one attacker can lock out all clients. Set CC_MCP_TRUST_PROXY=true when behind cloudflared.');
  } else {
    add('public url', 'warn', 'CC_MCP_PUBLIC_URL not set: only localhost Host headers are accepted');
  }
  const broad = config.allowedRoots.filter((r) => r === '/' || r === homedir());
  add('allowed roots', broad.length ? 'warn' : 'ok', config.allowedRoots.length ? (broad.length ? `too broad: ${broad.join(', ')}` : config.allowedRoots.join(', ')) : 'none (path-based tasks disabled; research mode only)');
  if (config.allowRepoUrl) add('repo_url', 'warn', `enabled for hosts: ${config.repoUrlHosts.join(', ')}`);

  const cf = await run('cloudflared', ['--version'], childEnv, 5000);
  add('cloudflared', cf.code === 0 ? 'ok' : 'warn', cf.code === 0 ? cf.stdout.trim().split('\n')[0] ?? 'installed' : 'not found in PATH (only needed on the machine that terminates the tunnel)');

  if (opts.live && claudeOk) {
    const started = Date.now();
    const live = await run(config.claudeBin, ['-p', '--output-format', 'json', '--model', config.defaultModel, '--effort', 'low', '--permission-mode', config.permissionMode], childEnv, 120_000, 'Reply with exactly: OK');
    const okReply = live.code === 0 && /OK/.test(live.stdout);
    add('live smoke test', okReply ? 'ok' : 'fail', okReply ? `claude replied in ${((Date.now() - started) / 1000).toFixed(1)}s` : (live.stderr || live.stdout).trim().slice(0, 300) || `exit code ${live.code}`);
  }
  return checks;
}

export function formatChecks(checks: Check[]): string {
  const icon = { ok: '✔', warn: '!', fail: '✖' } as const;
  return checks.map((c) => `${icon[c.status]} ${c.name.padEnd(18)} ${c.detail}`).join('\n');
}
