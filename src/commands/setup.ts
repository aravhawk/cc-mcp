import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { AuditLog } from '../audit.js';
import { AuthStore } from '../auth/store.js';
import { loadConfig, type Config } from '../config.js';
import { envFilePath, setEnvValues } from '../envfile.js';
import { UserError } from '../errors.js';
import type { ServiceBackend } from '../service/backend.js';
import { systemBackend, systemExec } from '../service/system.js';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { parseDuration } from '../util/duration.js';
import { installService } from './service.js';
import { formatChecks, runDoctor } from './doctor.js';

export interface Prompter {
  /** Returns the answer, or the fallback for an empty one. */
  ask(question: string, fallback?: string): Promise<string>;
}

export interface SetupOptions {
  publicUrl?: string;
  label?: string;
  expires?: string;
  installService: boolean;
  /** No questions: use the flags and defaults. */
  yes: boolean;
}

export interface SetupDeps {
  out: (line: string) => void;
  prompt: Prompter;
  backend: ServiceBackend;
  env: NodeJS.ProcessEnv;
  healthTimeoutMs?: number;
}

const step = (n: number, title: string) => `\n${n}/5 ${title}`;

/**
 * Walks a new machine from nothing to a running, boot-persistent server: Claude check, public URL, first token,
 * service, tunnel guidance. Every step is safe to rerun and skips what already exists.
 */
export async function runSetup(opts: SetupOptions, deps: SetupDeps): Promise<boolean> {
  const { out, prompt, env } = deps;
  const reload = (): Config => loadConfig(env);
  let config = reload();

  out(step(1, 'Claude Code'));
  for (let attempt = 0; ; attempt += 1) {
    const checks = await runDoctor(config, { env, backend: deps.backend });
    const claude = checks.filter((c) => c.name.startsWith('claude'));
    const broken = claude.find((c) => c.status === 'fail');
    claude.forEach((c) => out(`  ${c.status === 'ok' ? '✔' : '✖'} ${c.name}: ${c.detail}`));
    if (!broken) break;
    if (opts.yes || attempt >= 2) throw new UserError(broken.detail);
    await prompt.ask('Fix that in another terminal, then press Enter to re-check', '');
  }

  out(step(2, 'Public address'));
  let publicUrl = opts.publicUrl ?? config.publicUrl;
  if (!publicUrl && !opts.yes) publicUrl = (await prompt.ask('Public https URL for your tunnel (blank for local only)', '')) || undefined;
  const values: Record<string, string> = {};
  if (publicUrl) {
    values.CC_MCP_PUBLIC_URL = publicUrl;
    values.CC_MCP_TRUST_PROXY = 'true';
  }
  if (Object.keys(values).length > 0) {
    const file = envFilePath(env);
    setEnvValues(file, values);
    Object.assign(env, values);
    config = reload();
    out(`  wrote ${Object.keys(values).join(', ')} to ${file}`);
  } else out('  local only: nothing to configure');

  out(step(3, 'Access token'));
  const store = new AuthStore(config.dataDir);
  const active = (await store.list()).filter((t) => !t.revoked_at);
  if (active.length > 0 || config.oauth) out(`  ${active.length} token(s) already exist; keeping them`);
  else {
    const label = opts.label ?? (opts.yes ? 'client' : await prompt.ask('Name for the client that will connect', 'client'));
    const { token, record } = await store.createToken(label, { expiresInMs: opts.expires ? parseDuration(opts.expires) : undefined });
    new AuditLog(join(config.dataDir, 'audit.log')).log('token_created', { token_id: record.id, token_label: label, via: 'setup', os_user: userInfo().username });
    out(`  token for "${label}" (shown once, store it now):\n\n    ${token}\n`);
  }

  out(step(4, 'Background service'));
  if (!opts.installService) out('  skipped (--no-service). Start it with: cc-mcp serve');
  else {
    const installed = await installService(config, deps.backend, deps.healthTimeoutMs);
    out(`  ${installed.definition}`);
    out(installed.healthy ? `  running on ${config.host}:${config.port}, restarts on failure, starts at boot` : '  started, but /healthz is not answering yet: cc-mcp service logs');
    installed.notes.forEach((note) => out(`  note: ${note}`));
  }

  out(step(5, 'Cloudflare Tunnel'));
  if (!publicUrl) out('  skipped: no public URL. Rerun with --public-url https://cc.example.com when you are ready.');
  else {
    const hostname = new URL(publicUrl).hostname;
    const installed = (await systemExec('cloudflared', ['--version'])).code === 0;
    out(installed ? '  ✔ cloudflared is installed' : '  ✖ cloudflared is not installed: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
    out(`  Create the tunnel and point it at the loopback port:\n\n    cloudflared tunnel login\n    cloudflared tunnel create cc-mcp\n    cloudflared tunnel route dns cc-mcp ${hostname}\n    # ingress: ${hostname} -> http://${config.host}:${config.port}  (see deploy/cloudflared-config.yml)\n    sudo cloudflared --config ~/.cloudflared/config.yml service install\n`);
    out('  CC_MCP_TRUST_PROXY=true is already set: required behind a tunnel, or one visitor can lock out your own client.');
  }

  out('\nChecking everything');
  const checks = await runDoctor(config, { env, backend: deps.backend });
  out(formatChecks(checks));
  const base = publicUrl ?? `http://${config.host}:${config.port}`;
  out(`\nConnect your MCP client to ${base}/mcp with the header  Authorization: Bearer <token>`);
  return !checks.some((c) => c.status === 'fail');
}

export async function setupCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { 'public-url': { type: 'string' }, label: { type: 'string' }, expires: { type: 'string' }, yes: { type: 'boolean', short: 'y' }, 'no-service': { type: 'boolean' } },
  });
  const yes = values.yes ?? !process.stdin.isTTY;
  const rl = yes ? undefined : createInterface({ input: process.stdin, output: process.stdout });
  const prompt: Prompter = {
    async ask(question, fallback = '') {
      const answer = ((await rl?.question(`${question}${fallback ? ` [${fallback}]` : ''}: `)) ?? '').trim();
      return answer || fallback;
    },
  };
  try {
    const ok = await runSetup(
      { publicUrl: values['public-url'], label: values.label, expires: values.expires, installService: !values['no-service'], yes },
      { out: (line) => void process.stdout.write(line + '\n'), prompt, backend: systemBackend(), env: process.env },
    );
    if (!ok) process.exitCode = 1;
  } finally {
    rl?.close();
  }
}
