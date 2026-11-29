import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startTestServer, type TestServer } from './helpers.js';
import { INIT_BODY, mcpHeaders, raw } from './raw.js';

let srv: TestServer | undefined;
afterEach(async () => {
  await srv?.cleanup();
  srv = undefined;
});

const post = (s: TestServer, token?: string, extra: Record<string, string> = {}, body: string | Buffer = INIT_BODY) =>
  raw(s.url, { method: 'POST', path: '/mcp', headers: mcpHeaders(token, extra), body });

describe('bearer authentication', () => {
  it('rejects a request with no token', async () => {
    srv = await startTestServer();
    const res = await post(srv);
    expect(res.status).toBe(401);
    expect(String(res.headers['www-authenticate'])).toContain('Bearer');
    expect(String(res.headers['www-authenticate'])).not.toContain('invalid_token');
    expect(res.json).toEqual({ error: 'unauthorized' });
    expect(srv.auditLog().find((e) => e.event === 'auth_failure')?.reason).toBe('missing_token');
  });

  it('rejects a wrong token without revealing why', async () => {
    srv = await startTestServer();
    await srv.token('real');
    const wrong = 'ccm_' + 'x'.repeat(43);
    const res = await post(srv, wrong);
    expect(res.status).toBe(401);
    expect(String(res.headers['www-authenticate'])).toContain('invalid_token');
    expect(res.body).not.toContain('revoked');
    const garbage = await post(srv, 'not-a-token');
    expect(garbage.status).toBe(401);
    const reasons = srv.auditLog().filter((e) => e.event === 'auth_failure').map((e) => e.reason);
    expect(reasons).toEqual(['invalid_token', 'malformed_token']);
  });

  it('rejects a revoked token and records the reason', async () => {
    srv = await startTestServer();
    const token = await srv.token('hark');
    expect((await post(srv, token)).status).toBe(200);
    const revoked = await srv.running.authStore.revoke('hark');
    expect(revoked).toHaveLength(1);
    const res = await post(srv, token);
    expect(res.status).toBe(401);
    expect(srv.auditLog().at(-1)?.reason).toBe('revoked_token');
  });

  it('rejects an expired token', async () => {
    srv = await startTestServer();
    const token = await srv.token('short', { expiresInMs: 20 });
    await new Promise((r) => setTimeout(r, 60));
    const res = await post(srv, token);
    expect(res.status).toBe(401);
    expect(srv.auditLog().at(-1)?.reason).toBe('expired_token');
  });

  it('accepts a valid token and handles initialize', async () => {
    srv = await startTestServer();
    const token = await srv.token('hark');
    const res = await post(srv, token);
    expect(res.status).toBe(200);
    expect(res.json.result.serverInfo.name).toBe('cc-mcp');
  });

  it('stores only hashes, with 256-bit tokens and a private file', async () => {
    srv = await startTestServer();
    const token = await srv.token('hark');
    expect(token).toMatch(/^ccm_[A-Za-z0-9_-]{43}$/);
    const file = join(srv.config.dataDir, 'state', 'auth.json');
    const contents = readFileSync(file, 'utf8');
    expect(contents).not.toContain(token);
    expect(contents).toMatch(/"hash": "[0-9a-f]{64}"/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const other = await srv.token('other');
    expect(other).not.toBe(token);
  });

  it('rotates a token, optionally keeping the old one alive for a grace period', async () => {
    srv = await startTestServer();
    const store = srv.running.authStore;
    const old = await srv.token('hark');
    const hard = await store.rotate('hark');
    expect(hard.token).not.toBe(old);
    expect((await post(srv, old)).status).toBe(401);
    expect((await post(srv, hard.token)).status).toBe(200);

    const soft = await store.rotate('hark', { graceMs: 60_000 });
    expect((await post(srv, hard.token)).status).toBe(200);
    expect((await post(srv, soft.token)).status).toBe(200);
    await expect(store.rotate('missing')).rejects.toThrow(/no active token/);
  });

  it('never writes token values to the audit log', async () => {
    srv = await startTestServer();
    const good = await srv.token('hark');
    const bad = 'ccm_' + 'y'.repeat(43);
    await post(srv, bad);
    const c = await srv.client(good);
    await c.call('start_task', { prompt: 'audit me' });
    const text = readFileSync(join(srv.config.dataDir, 'audit.log'), 'utf8');
    expect(text).not.toContain(good);
    expect(text).not.toContain(bad);
    const start = srv.auditLog().find((e) => e.event === 'task_start');
    expect(start?.token_label).toBe('hark');
    expect(start?.prompt_chars).toBe(8);
  });
});

describe('public endpoint hardening', () => {
  it('serves only /healthz without credentials and leaks nothing', async () => {
    srv = await startTestServer();
    const health = await raw(srv.url, { path: '/healthz' });
    expect(health.status).toBe(200);
    expect(health.json).toEqual({ status: 'ok' });
    expect((await raw(srv.url, { path: '/' })).status).toBe(404);
    expect((await raw(srv.url, { path: '/tasks' })).status).toBe(404);
    expect((await raw(srv.url, { path: '/.well-known/oauth-authorization-server' })).status).toBe(404);
    expect((await raw(srv.url, { path: '/register', method: 'POST', body: '{}' })).status).toBe(404);
    expect((await raw(srv.url, { path: '/mcp' })).status).toBe(401);
  });

  it('rejects unexpected Host headers and accepts the tunnel hostname', async () => {
    srv = await startTestServer({ CC_MCP_PUBLIC_URL: 'https://cc.example.com' });
    const token = await srv.token('hark');
    const evil = await post(srv, token, { host: 'evil.example.org' });
    expect(evil.status).toBe(421);
    const tunnel = await post(srv, token, { host: 'cc.example.com' });
    expect(tunnel.status).toBe(200);
    const extra = await startTestServer({ CC_MCP_ALLOWED_HOSTS: 'other.example.net' });
    const t2 = await extra.token('x');
    expect((await post(extra, t2, { host: 'other.example.net:443' })).status).toBe(200);
    await extra.cleanup();
  });

  it('rejects browser origins that are not allowed', async () => {
    srv = await startTestServer();
    const token = await srv.token('hark');
    const res = await post(srv, token, { origin: 'https://evil.example.org' });
    expect(res.status).toBe(403);
    expect(srv.auditLog().some((e) => e.event === 'origin_rejected')).toBe(true);
  });

  it('caps the request body and checks content type and method', async () => {
    srv = await startTestServer({ CC_MCP_MAX_BODY_BYTES: '2048' });
    const token = await srv.token('hark');
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(5000) } });
    expect((await post(srv, token, {}, big)).status).toBe(413);
    const chunked = await raw(srv.url, { method: 'POST', path: '/mcp', headers: { ...mcpHeaders(token), 'transfer-encoding': 'chunked' }, body: big });
    expect(chunked.status).toBe(413);
    const wrongType = await raw(srv.url, { method: 'POST', path: '/mcp', headers: { ...mcpHeaders(token), 'content-type': 'text/plain' }, body: INIT_BODY });
    expect(wrongType.status).toBe(415);
    expect((await raw(srv.url, { method: 'GET', path: '/mcp', headers: mcpHeaders(token) })).status).toBe(405);
    expect((await post(srv, token, {}, '{not json')).status).toBe(400);
  });

  it('rate limits per IP', async () => {
    srv = await startTestServer({ CC_MCP_RATE_LIMIT_PER_MINUTE: '5' });
    const statuses: number[] = [];
    for (let i = 0; i < 8; i += 1) statuses.push((await raw(srv.url, { path: '/healthz' })).status);
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(statuses.slice(5)).toEqual([429, 429, 429]);
    const limited = await raw(srv.url, { path: '/healthz' });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(srv.auditLog().filter((e) => e.event === 'rate_limited')).toHaveLength(1);
  });

  it('locks an IP out after repeated auth failures, even for a valid token', async () => {
    srv = await startTestServer({ CC_MCP_AUTH_MAX_FAILURES: '3' });
    const good = await srv.token('hark');
    const bad = 'ccm_' + 'z'.repeat(43);
    expect([(await post(srv, bad)).status, (await post(srv, bad)).status, (await post(srv, bad)).status]).toEqual([401, 401, 401]);
    const blocked = await post(srv, good);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(30);
    expect(srv.auditLog().some((e) => e.event === 'auth_lockout')).toBe(true);
    expect(srv.auditLog().some((e) => e.event === 'auth_blocked')).toBe(true);
  });

  it('ignores CF-Connecting-IP unless the trusted-proxy flag is set', async () => {
    srv = await startTestServer({ CC_MCP_AUTH_MAX_FAILURES: '2' });
    const good = await srv.token('hark');
    const bad = 'ccm_' + 'z'.repeat(43);
    await post(srv, bad, { 'cf-connecting-ip': '203.0.113.1' });
    await post(srv, bad, { 'cf-connecting-ip': '203.0.113.2' });
    expect((await post(srv, good, { 'cf-connecting-ip': '203.0.113.3' })).status).toBe(429);
    expect(srv.auditLog().find((e) => e.event === 'auth_failure')?.ip).toBe('127.0.0.1');
  });

  it('warns once when a tunnel forwards client IPs but CC_MCP_TRUST_PROXY is off', async () => {
    srv = await startTestServer();
    for (let i = 0; i < 2; i += 1) await raw(srv.url, { path: '/healthz', headers: { 'cf-connecting-ip': '203.0.113.5' } });
    const warnings = srv.logs.filter((l) => l.includes('CC_MCP_TRUST_PROXY'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('lock out everyone');
  });

  it('stays quiet about it when the proxy is trusted or no header is present', async () => {
    srv = await startTestServer({ CC_MCP_TRUST_PROXY: 'true' });
    await raw(srv.url, { path: '/healthz', headers: { 'cf-connecting-ip': '203.0.113.5' } });
    expect(srv.logs).toEqual([]);
    const plain = await startTestServer();
    await raw(plain.url, { path: '/healthz' });
    expect(plain.logs).toEqual([]);
    await plain.cleanup();
  });

  it('locks out by CF-Connecting-IP when the proxy is trusted', async () => {
    srv = await startTestServer({ CC_MCP_AUTH_MAX_FAILURES: '2', CC_MCP_TRUST_PROXY: 'true' });
    const good = await srv.token('hark');
    const bad = 'ccm_' + 'z'.repeat(43);
    await post(srv, bad, { 'cf-connecting-ip': '203.0.113.1' });
    await post(srv, bad, { 'cf-connecting-ip': '203.0.113.1' });
    expect((await post(srv, good, { 'cf-connecting-ip': '203.0.113.1' })).status).toBe(429);
    expect((await post(srv, good, { 'cf-connecting-ip': '203.0.113.9' })).status).toBe(200);
    expect(srv.auditLog().find((e) => e.event === 'auth_failure')?.ip).toBe('203.0.113.1');
    const spoofed = await post(srv, bad, { 'cf-connecting-ip': 'not-an-ip' });
    expect(spoofed.status).toBe(401);
  });
});
