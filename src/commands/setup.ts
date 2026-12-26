import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { AuditLog } from '../audit.js';
import { AuthStore, isValidLabel, LABEL_RULE } from '../auth/store.js';
import { parseConfig, type Config } from '../config.js';
import { envFilePath, parseEnv, removeEnvValues, setEnvValues } from '../envfile.js';
import { UserError } from '../errors.js';
import type { ServiceBackend } from '../service/backend.js';
import { loopbackUrl } from '../service/health.js';
import { systemBackend, systemExec } from '../service/system.js';
import { parseDuration } from '../util/duration.js';
import { checkPort, nextFreePort, parsePort, type PortCheck } from '../util/port.js';
import { parsePublicUrl } from '../util/url.js';
import { installService } from './service.js';
import { formatChecks, runDoctor } from './doctor.js';

export interface Prompter {
  /** Returns the answer, or the fallback for an empty one. */
  ask(question: string, fallback?: string): Promise<string>;
}

export interface SetupOptions {
  publicUrl?: string;
  /** The port to listen on, as typed. Skips the question. */
  port?: string;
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
  /** Whether a port can be listened on; defaults to trying it. */
  checkPort?: (port: number, host: string) => Promise<PortCheck>;
}

const step = (n: number, title: string) => `\n${n}/5 ${title}`;

/** The value as it will be stored: public URLs are normalised, everything else is kept as typed. */
const storable = (key: string, value: string): string => {
  if (key !== 'CC_MCP_PUBLIC_URL') return value;
  const parsed = parsePublicUrl(value);
  return parsed.ok ? parsed.url : value;
};

const readEnvValues = (file: string): Record<string, string> => parseEnv(existsSync(file) ? readFileSync(file, 'utf8') : '');

/**
 * A bad value in the env file must never lock the wizard out of fixing it. Loads leniently, then walks the
 * problems one at a time: take the flag that replaces it or ask for a new value (blank removes the line), check it,
 * and only then write it.
 */
async function repairConfig(env: NodeJS.ProcessEnv, file: string, deps: Pick<SetupDeps, 'out' | 'prompt'>, yes: boolean, flags: Pick<SetupOptions, 'publicUrl' | 'port'> = {}): Promise<Config> {
  for (;;) {
    const { config, problems } = parseConfig(env);
    // A replacement port must pass the availability check in step 2 before we save it.
    const problem = problems.find((p) => !(p.key === 'CC_MCP_PORT' && flags.port && readEnvValues(file)[p.key] === env[p.key]));
    if (!problem) return config;

    deps.out(`  ✖ ${problem.message}`);
    const stored = readEnvValues(file)[problem.key];
    if (stored === undefined || env[problem.key] !== stored) {
      throw new UserError(`${problem.key} is set in the environment, not in ${file}. Correct or unset it there, then rerun setup.`);
    }
    const flag = problem.key === 'CC_MCP_PUBLIC_URL' ? flags.publicUrl : undefined;
    if (flag === undefined && yes) throw new UserError(`Fix the ${problem.key} line in ${file}, or rerun setup without --yes to be asked.`);

    const answer = flag ?? (await deps.prompt.ask(`New value for ${problem.key} (blank removes the line)`, ''));
    if (!answer) {
      removeEnvValues(file, [problem.key]);
      delete env[problem.key];
      deps.out(`  removed ${problem.key} from ${file}`);
      continue;
    }
    const value = storable(problem.key, answer);
    const still = parseConfig({ ...env, [problem.key]: value }).problems.find((p) => p.key === problem.key);
    if (still) {
      if (flag !== undefined) throw new UserError(still.message);
      deps.out(`  ✖ ${still.message}`);
      continue;
    }
    setEnvValues(file, { [problem.key]: value });
    env[problem.key] = value;
    deps.out(`  fixed ${problem.key}`);
  }
}

/**
 * The service reads only the env file, so settings that exist just in this shell (typically CLAUDE_CODE_OAUTH_TOKEN
 * from "claude setup-token" in ~/.profile) would silently be missing there. Offer to save the token; name the rest.
 */
async function keepShellSettings(env: NodeJS.ProcessEnv, file: string, deps: Pick<SetupDeps, 'out' | 'prompt'>, yes: boolean): Promise<void> {
  const saved = readEnvValues(file);
  const passedByUnit = new Set(['CC_MCP_HOME', 'CC_MCP_ENV_FILE']);
  const shellOnly = Object.keys(env)
    .filter((key) => (key === 'CLAUDE_CODE_OAUTH_TOKEN' || key.startsWith('CC_MCP_')) && !passedByUnit.has(key))
    .filter((key) => env[key]?.trim() && saved[key] !== env[key])
    .sort();
  if (shellOnly.includes('CLAUDE_CODE_OAUTH_TOKEN') && !yes) {
    const answer = await deps.prompt.ask(`CLAUDE_CODE_OAUTH_TOKEN is set in this shell but not in ${file}, so the service would run without it. Save it there (mode 600)? [Y/n]`, 'y');
    if (/^(y(es)?)?$/i.test(answer.trim())) {
      setEnvValues(file, { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN! });
      shellOnly.splice(shellOnly.indexOf('CLAUDE_CODE_OAUTH_TOKEN'), 1);
      deps.out(`  saved CLAUDE_CODE_OAUTH_TOKEN to ${file}`);
    }
  }
  if (shellOnly.length > 0) deps.out(`  ! set in this shell but not in ${file}, so the service will not see them: ${shellOnly.join(', ')}. Add them to the file.`);
}

/** Asks until the answer is acceptable; a blank answer means "skip" when allowed. */
async function askValid<T>(deps: Pick<SetupDeps, 'out' | 'prompt'>, question: string, fallback: string, check: (answer: string) => { ok: true; value: T } | { ok: false; reason: string } | Promise<{ ok: true; value: T } | { ok: false; reason: string }>): Promise<T> {
  for (;;) {
    const checked = await check(await deps.prompt.ask(question, fallback));
    if (checked.ok) return checked.value;
    deps.out(`  ✖ ${checked.reason}`);
  }
}

/**
 * Walks a new machine from nothing to a running, boot-persistent server: Claude check, public URL, first token,
 * service, tunnel guidance. Input is validated before anything is written, and every step is safe to rerun.
 */
export async function runSetup(opts: SetupOptions, deps: SetupDeps): Promise<boolean> {
  const { out, prompt, env } = deps;
  const file = envFilePath(env);

  const flagUrl = opts.publicUrl?.trim() ? parsePublicUrl(opts.publicUrl) : undefined;
  if (flagUrl && !flagUrl.ok) throw new UserError(`--public-url: ${flagUrl.reason}`);
  if (opts.label !== undefined && !isValidLabel(opts.label)) throw new UserError(`--label must be ${LABEL_RULE}`);
  const flagPort = opts.port === undefined ? undefined : parsePort(opts.port);
  if (flagPort && !flagPort.ok) throw new UserError(`--port: ${flagPort.reason}`);
  if (opts.expires) {
    try {
      parseDuration(opts.expires);
    } catch (err) {
      throw new UserError(`--expires: ${(err as Error).message}`);
    }
  }

  const { problems } = parseConfig(env);
  if (problems.length) out('Your configuration has a problem, which setup can fix:');
  let config = await repairConfig(env, file, deps, opts.yes, { publicUrl: flagUrl?.url, port: opts.port });

  out(step(1, 'Claude Code'));
  for (let attempt = 0; ; attempt += 1) {
    const checks = await runDoctor(config, { env, backend: deps.backend });
    const claude = checks.filter((c) => c.name.startsWith('claude'));
    const broken = claude.find((c) => c.status === 'fail');
    claude.forEach((c) => out(`  ${{ ok: '✔', warn: '!', fail: '✖' }[c.status]} ${c.name}: ${c.detail}`));
    if (!broken) break;
    if (opts.yes || attempt >= 2) throw new UserError(broken.detail);
    await prompt.ask('Fix that in another terminal, then press Enter to re-check', '');
  }

  out(step(2, 'Public address and port'));
  let publicUrl = flagUrl?.ok ? flagUrl.url : config.publicUrl;
  if (!publicUrl && !opts.yes) {
    publicUrl = await askValid<string | undefined>(deps, 'Public hostname for your tunnel, e.g. cc.example.com (blank for local only)', '', (answer) => {
      if (!answer.trim()) return { ok: true, value: undefined };
      const parsed = parsePublicUrl(answer);
      return parsed.ok ? { ok: true, value: parsed.url } : parsed;
    });
    if (publicUrl) out(`  using ${publicUrl}`);
  }
  const values: Record<string, string> = {};
  if (publicUrl) {
    values.CC_MCP_PUBLIC_URL = publicUrl;
    values.CC_MCP_TRUST_PROXY = 'true';
  }

  // The port our own running service holds is not "in use": setup is allowed to keep it.
  const validPort = !problems.some((p) => p.key === 'CC_MCP_PORT');
  const ownPort = validPort && (await deps.backend.status().catch(() => undefined))?.active ? config.port : undefined;
  const available = async (port: number): Promise<PortCheck> => (port === ownPort ? { ok: true } : (deps.checkPort ?? checkPort)(port, config.host));
  let port: number;
  if (flagPort) {
    const free = await available(flagPort.port);
    if (!free.ok) throw new UserError(`--port: ${free.reason}`);
    port = flagPort.port;
  } else {
    const preferred = config.port || 8787;
    const suggested = (await available(preferred)).ok ? preferred : await nextFreePort(preferred + 1, config.host, available);
    if (suggested !== preferred) out(`  port ${preferred} is taken on this machine; ${opts.yes ? 'using' : 'suggesting'} ${suggested}`);
    port = opts.yes ? suggested : await askValid(deps, 'Port for the server (loopback, behind your tunnel)', String(suggested), async (answer) => {
      const parsed = parsePort(answer || String(suggested));
      if (!parsed.ok) return parsed;
      const free = await available(parsed.port);
      return free.ok ? { ok: true, value: parsed.port } : free;
    });
  }
  // The built-in default needs no line of its own, but a port that differs from it, or that a line already names, must be saved.
  if (port !== 8787 || readEnvValues(file).CC_MCP_PORT !== undefined) values.CC_MCP_PORT = String(port);
  out(`  port ${port}`);
  // Compared with the file, not the environment: the service reads only the file, so a value exported in this shell
  // still has to be written.
  const saved = readEnvValues(file);
  const unchanged = Object.entries(values).every(([key, value]) => saved[key] === value);
  if (Object.keys(values).length > 0 && !unchanged) {
    setEnvValues(file, values);
    out(`  wrote ${Object.keys(values).join(', ')} to ${file}`);
  } else out(publicUrl ? `  ${publicUrl} (already configured)` : '  local only: nothing to configure');
  // The selected port can match the file (or the built-in default) but differ from this shell.
  Object.assign(env, values);
  if (values.CC_MCP_PORT === undefined) delete env.CC_MCP_PORT;
  config = await repairConfig(env, file, deps, opts.yes);

  out(step(3, 'Access token'));
  const store = new AuthStore(config.dataDir);
  const now = Date.now();
  const active = (await store.list()).filter((t) => !t.revoked_at && !(t.expires_at && Date.parse(t.expires_at) <= now));
  if (active.length > 0) out(`  ${active.length} active token(s) already exist; keeping them`);
  else if (config.oauth) out('  none needed: OAuth is on, so clients pair with "cc-mcp pair"');
  else {
    const label =
      opts.label ??
      (opts.yes
        ? 'client'
        : await askValid(deps, 'Name for the client that will connect', 'client', (answer) =>
            isValidLabel(answer) ? { ok: true, value: answer } : { ok: false, reason: `use ${LABEL_RULE}` },
          ));
    const { token, record } = await store.createToken(label, { expiresInMs: opts.expires ? parseDuration(opts.expires) : undefined });
    new AuditLog(join(config.dataDir, 'audit.log')).log('token_created', { token_id: record.id, token_label: label, via: 'setup', os_user: userInfo().username });
    out(`  token for "${label}" (shown once, store it now):\n\n    ${token}\n`);
  }

  out(step(4, 'Background service'));
  if (!opts.installService) out('  skipped (--no-service). Start it with: cc-mcp serve');
  else {
    await keepShellSettings(env, file, deps, opts.yes);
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
    out(`  Create the tunnel and point it at the loopback port:\n\n    cloudflared tunnel login\n    cloudflared tunnel create cc-mcp\n    cloudflared tunnel route dns cc-mcp ${hostname}\n    # ingress: ${hostname} -> ${loopbackUrl(config)}  (see deploy/cloudflared-config.yml)\n    sudo cloudflared --config ~/.cloudflared/config.yml service install\n`);
    out('  CC_MCP_TRUST_PROXY=true is already set: required behind a tunnel, or one visitor can lock out your own client.');
  }

  out('\nChecking everything');
  const checks = await runDoctor(config, { env, backend: deps.backend });
  out(formatChecks(checks));
  const base = publicUrl ?? loopbackUrl(config);
  out(`\nConnect your MCP client to ${base}/mcp with the header  Authorization: Bearer <token>`);
  return !checks.some((c) => c.status === 'fail');
}

export async function setupCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { 'public-url': { type: 'string' }, port: { type: 'string' }, label: { type: 'string' }, expires: { type: 'string' }, yes: { type: 'boolean', short: 'y' }, 'no-service': { type: 'boolean' } },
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
      { publicUrl: values['public-url'], port: values.port, label: values.label, expires: values.expires, installService: !values['no-service'], yes },
      { out: (line) => void process.stdout.write(line + '\n'), prompt, backend: systemBackend(), env: process.env },
    );
    if (!ok) process.exitCode = 1;
  } finally {
    rl?.close();
  }
}
