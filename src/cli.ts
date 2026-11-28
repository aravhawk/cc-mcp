#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { AuditLog } from './audit.js';
import { decidePairing, formatPairingCode, listPending } from './auth/pairing.js';
import { AuthStore } from './auth/store.js';
import { ConfigError, loadConfig } from './config.js';
import { formatChecks, runDoctor } from './doctor.js';
import { createLogger } from './log.js';
import { safeError } from './redact.js';
import { startServer, stateDir } from './serve.js';
import { parseDuration } from './util/misc.js';

const version = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

const HELP = `cc-mcp ${version}: self-hosted MCP server that runs Claude Code tasks asynchronously

Usage:
  cc-mcp serve                          Start the MCP server (default command)
  cc-mcp token create --label <name> [--expires 90d]
  cc-mcp token list
  cc-mcp token revoke <id|label>
  cc-mcp token rotate <id|label> [--grace 1h] [--expires 90d]
  cc-mcp pair                           List pending OAuth pairing requests
  cc-mcp pair <CODE> [--deny] [--yes]   Approve (or deny) an OAuth client
  cc-mcp doctor [--live] [--json]       Check Node, Claude Code, auth and config
  cc-mcp --version | --help

Configuration is read from CC_MCP_* environment variables; see docs/configuration.md.
`;

function fail(message: string): never {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

async function tokenCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const config = loadConfig();
  const store = new AuthStore(stateDir(config));
  const audit = new AuditLog(join(config.dataDir, 'audit.log'));
  const who = { via: 'cli', os_user: process.env.USER ?? 'unknown' };
  const parsed = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { label: { type: 'string', short: 'l' }, expires: { type: 'string' }, grace: { type: 'string' } },
  });
  const expiresInMs = parsed.values.expires ? parseDuration(parsed.values.expires) : undefined;

  if (sub === 'create') {
    const label = parsed.values.label ?? parsed.positionals[0];
    if (!label) fail('token create requires --label <name>');
    const { token, record } = await store.createToken(label, { expiresInMs });
    audit.log('token_created', { token_id: record.id, token_label: label, expires_at: record.expires_at, ...who });
    process.stderr.write(`Created token ${record.id} (label "${label}")${record.expires_at ? `, expires ${record.expires_at}` : ''}.\nStore it now: it cannot be shown again.\n`);
    process.stdout.write(token + '\n');
    return;
  }
  if (sub === 'list') {
    const rows = await store.list();
    if (rows.length === 0) return void process.stdout.write('no tokens\n');
    for (const t of rows) {
      const status = t.revoked_at ? 'revoked' : t.expires_at && Date.parse(t.expires_at) <= Date.now() ? 'expired' : 'active';
      process.stdout.write(`${t.id}  ${status.padEnd(8)}  ${t.label.padEnd(24)}  created ${t.created_at}${t.expires_at ? `  expires ${t.expires_at}` : ''}\n`);
    }
    return;
  }
  const target = parsed.positionals[0];
  if (sub === 'revoke') {
    if (!target) fail('token revoke requires a token id or label');
    const revoked = await store.revoke(target);
    if (revoked.length === 0) fail(`no active token matches "${target}"`);
    for (const t of revoked) audit.log('token_revoked', { token_id: t.id, token_label: t.label, ...who });
    process.stdout.write(`revoked ${revoked.map((t) => t.id).join(', ')}\n`);
    return;
  }
  if (sub === 'rotate') {
    if (!target) fail('token rotate requires a token id or label');
    const graceMs = parsed.values.grace ? parseDuration(parsed.values.grace) : 0;
    const { token, record, previous } = await store.rotate(target, { graceMs, expiresInMs });
    audit.log('token_rotated', { token_id: record.id, previous_token_id: previous.id, token_label: record.label, grace_ms: graceMs, ...who });
    process.stderr.write(`Rotated "${record.label}": new token ${record.id}; ${previous.id} ${graceMs ? `stays valid for ${parsed.values.grace}` : 'is revoked'}.\n`);
    process.stdout.write(token + '\n');
    return;
  }
  fail('usage: cc-mcp token <create|list|revoke|rotate>');
}

async function pairCommand(args: string[]): Promise<void> {
  const parsed = parseArgs({ args, allowPositionals: true, options: { deny: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } } });
  const config = loadConfig();
  const store = new AuthStore(stateDir(config));
  const audit = new AuditLog(join(config.dataDir, 'audit.log'));
  const code = parsed.positionals[0];

  if (!code) {
    const pending = await listPending(store);
    if (pending.length === 0) return void process.stdout.write('no pending pairing requests\n');
    for (const { pending: p, client } of pending) {
      process.stdout.write(`${formatPairingCode(p.pairing_code)}  "${client?.client_name ?? 'unknown'}"  redirects to ${new URL(p.redirect_uri).host}  created ${p.created_at}\n`);
    }
    return;
  }

  const candidates = await listPending(store);
  const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const match = candidates.find((c) => c.pending.pairing_code === normalized);
  if (!match) fail('no pending authorization with that pairing code (it may have expired)');
  process.stdout.write(`Client:    ${match.client?.client_name ?? 'unknown'}\nRedirect:  ${match.pending.redirect_uri}\nRequested: ${match.pending.created_at}\n`);
  if (!parsed.values.yes) {
    if (!process.stdin.isTTY) fail('refusing to approve non-interactively; pass --yes');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`${parsed.values.deny ? 'Deny' : 'Approve'} this client? [y/N] `);
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) fail('cancelled');
  }
  const decision = parsed.values.deny ? 'denied' : 'approved';
  await decidePairing(store, code, decision);
  audit.log(`oauth_pairing_${decision}`, { client_id: match.pending.client_id, client_name: match.client?.client_name, os_user: process.env.USER ?? 'unknown' });
  process.stdout.write(decision === 'approved' ? 'approved: the client will finish connecting within a few seconds\n' : 'denied\n');
}

async function doctorCommand(args: string[]): Promise<void> {
  const parsed = parseArgs({ args, options: { live: { type: 'boolean' }, json: { type: 'boolean' } } });
  const checks = await runDoctor(loadConfig(), { live: parsed.values.live });
  process.stdout.write((parsed.values.json ? JSON.stringify(checks, null, 2) : formatChecks(checks)) + '\n');
  if (checks.some((c) => c.status === 'fail')) process.exit(1);
}

async function serveCommand(): Promise<void> {
  const config = loadConfig();
  const log = createLogger(config.logLevel);
  const running = await startServer(config, { log });
  if ((await running.authStore.list()).length === 0 && !config.oauth) {
    log.warn('no bearer tokens exist yet: run "cc-mcp token create --label <client>"');
  }
  if (config.publicUrl && !config.trustProxy) {
    log.warn('CC_MCP_PUBLIC_URL is set but CC_MCP_TRUST_PROXY is not: all tunnel traffic will share the IP 127.0.0.1 for rate limiting');
  }
  const shutdown = (signal: string) => {
    log.info('shutting down (running tasks keep going)', { signal });
    void running.stop().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

async function main(): Promise<void> {
  const [command = 'serve', ...rest] = process.argv.slice(2);
  switch (command) {
    case 'serve':
      return serveCommand();
    case 'token':
      return tokenCommand(rest);
    case 'pair':
      return pairCommand(rest);
    case 'doctor':
      return doctorCommand(rest);
    case '--version':
    case '-v':
    case 'version':
      return void process.stdout.write(version + '\n');
    case '--help':
    case '-h':
    case 'help':
      return void process.stdout.write(HELP);
    default:
      process.stderr.write(HELP);
      process.exit(2);
  }
}

main().catch((err: unknown) => {
  fail(err instanceof ConfigError ? err.message : safeError(err));
});
