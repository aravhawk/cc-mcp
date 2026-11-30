import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decidePairing, listPending } from '../src/auth/pairing.js';
import { startTestServer, type TestServer } from './helpers.js';
import { INIT_BODY, mcpHeaders, raw } from './raw.js';

const HOST = 'cc.example.com';
const ISSUER = `https://${HOST}`;
const REDIRECT = 'https://hark.example/callback';

let srv: TestServer;
beforeEach(async () => {
  srv = await startTestServer({ CC_MCP_OAUTH: 'true', CC_MCP_PUBLIC_URL: ISSUER });
});
afterEach(async () => {
  await srv.cleanup();
});

const o = (path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
  raw(srv.url, { path, method: opts.method, body: opts.body, headers: { host: HOST, ...opts.headers } });

const form = (data: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(data).toString(),
});

async function register(extra: Record<string, unknown> = {}) {
  const res = await o('/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Hark', redirect_uris: [REDIRECT], ...extra }) });
  expect(res.status).toBe(201);
  return res.json as { client_id: string; client_secret?: string };
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function authorize(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-123',
    resource: `${ISSUER}/mcp`,
    ...extra,
  });
  const res = await o(`/authorize?${params}`);
  const pairing = /([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(res.body)?.[1];
  const id = /const id="([0-9a-f]{32})"/.exec(res.body)?.[1];
  return { res, pairing, id };
}

async function fullFlow() {
  const client = await register();
  const { verifier, challenge } = pkce();
  const { pairing, id } = await authorize(client.client_id, challenge);
  expect(pairing).toBeTruthy();
  expect((await o(`/authorize/status?id=${id}`)).json).toEqual({ status: 'pending' });
  await decidePairing(srv.running.authStore, pairing!, 'approved');
  const status = (await o(`/authorize/status?id=${id}`)).json as { status: string; redirect: string };
  const redirect = new URL(status.redirect);
  const code = redirect.searchParams.get('code')!;
  const tokens = await o('/token', form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier }));
  return { client, verifier, challenge, status, redirect, code, tokens };
}

describe('OAuth 2.1 with pairing-code approval', () => {
  it('publishes discovery metadata', async () => {
    const as = (await o('/.well-known/oauth-authorization-server')).json;
    expect(as.issuer).toBe(ISSUER);
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.registration_endpoint).toBe(`${ISSUER}/register`);
    const pr = (await o('/.well-known/oauth-protected-resource')).json;
    expect(pr).toMatchObject({ resource: `${ISSUER}/mcp`, authorization_servers: [ISSUER] });
    const unauth = await o('/mcp', { method: 'POST', headers: mcpHeaders(), body: INIT_BODY });
    expect(unauth.status).toBe(401);
    expect(String(unauth.headers['www-authenticate'])).toContain(`resource_metadata="${ISSUER}/.well-known/oauth-protected-resource"`);
  });

  it('completes register, authorize, pair, token, MCP call and refresh', async () => {
    const { redirect, tokens, client } = await fullFlow();
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT);
    expect(redirect.searchParams.get('state')).toBe('st-123');
    expect(redirect.searchParams.get('iss')).toBe(ISSUER);
    expect(tokens.status).toBe(200);
    expect(tokens.headers['cache-control']).toBe('no-store');
    const t = tokens.json as { access_token: string; refresh_token: string; token_type: string; expires_in: number };
    expect(t.token_type).toBe('Bearer');
    expect(t.access_token).toMatch(/^cca_/);
    expect(t.refresh_token).toMatch(/^ccr_/);

    const mcp = await o('/mcp', { method: 'POST', headers: mcpHeaders(t.access_token), body: INIT_BODY });
    expect(mcp.status).toBe(200);
    const asRefresh = await o('/mcp', { method: 'POST', headers: mcpHeaders(t.refresh_token), body: INIT_BODY });
    expect(asRefresh.status).toBe(401);

    const refreshed = await o('/token', form({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: client.client_id }));
    expect(refreshed.status).toBe(200);
    const t2 = refreshed.json as { access_token: string; refresh_token: string };
    expect(t2.refresh_token).not.toBe(t.refresh_token);
    expect((await o('/mcp', { method: 'POST', headers: mcpHeaders(t2.access_token), body: INIT_BODY })).status).toBe(200);

    const replay = await o('/token', form({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: client.client_id }));
    expect(replay.status).toBe(400);
    expect(replay.json.error).toBe('invalid_grant');
    expect((await o('/mcp', { method: 'POST', headers: mcpHeaders(t2.access_token), body: INIT_BODY })).status).toBe(401);
  });

  it('lets an OAuth principal use tools, isolated under its own label', async () => {
    const { tokens } = await fullFlow();
    const c = await srv.client((tokens.json as { access_token: string }).access_token);
    const started = await c.call('start_task', { prompt: 'oauth task' });
    expect(started.isError).toBe(false);
    const label = srv.auditLog().find((e) => e.event === 'task_start')?.token_label as string;
    expect(label).toMatch(/^oauth:Hark:/);
    const bearer = await srv.client(await srv.token('bearer-user'));
    expect((await bearer.call('get_task', { task_id: started.data.id })).isError).toBe(true);
    await c.call('wait_task', { task_id: started.data.id, timeout_seconds: 20 });
  });

  it('shows the pairing request to the operator and supports denial', async () => {
    const client = await register();
    const { challenge } = pkce();
    const { pairing, id } = await authorize(client.client_id, challenge);
    const pending = await listPending(srv.running.authStore);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.client?.client_name).toBe('Hark');
    await decidePairing(srv.running.authStore, pairing!, 'denied');
    const status = (await o(`/authorize/status?id=${id}`)).json as { status: string; redirect: string };
    expect(status.status).toBe('denied');
    expect(new URL(status.redirect).searchParams.get('error')).toBe('access_denied');
    await expect(decidePairing(srv.running.authStore, 'ZZZZ-ZZZZ', 'approved')).rejects.toThrow(/no pending/);
  });

  it('requires PKCE and rejects a wrong verifier', async () => {
    const client = await register();
    const noPkce = await o(`/authorize?${new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT })}`);
    expect(noPkce.status).toBe(400);
    const { challenge } = pkce();
    const { pairing, id } = await authorize(client.client_id, challenge);
    await decidePairing(srv.running.authStore, pairing!, 'approved');
    const { redirect } = (await o(`/authorize/status?id=${id}`)).json as { redirect: string };
    const code = new URL(redirect).searchParams.get('code')!;
    const bad = await o('/token', form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: randomBytes(32).toString('base64url') }));
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe('invalid_grant');
  });

  it('revokes tokens when an authorization code is replayed', async () => {
    const { client, code, verifier, tokens } = await fullFlow();
    const access = (tokens.json as { access_token: string }).access_token;
    const replay = await o('/token', form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier }));
    expect(replay.status).toBe(400);
    expect((await o('/mcp', { method: 'POST', headers: mcpHeaders(access), body: INIT_BODY })).status).toBe(401);
  });

  it('rejects unregistered clients and redirect URIs, and bad registrations', async () => {
    const unknown = await authorize('ccc_unknown', pkce().challenge);
    expect(unknown.res.status).toBe(400);
    const client = await register();
    const wrongRedirect = await authorize(client.client_id, pkce().challenge, { redirect_uri: 'https://evil.example/cb' });
    expect(wrongRedirect.res.status).toBe(400);
    for (const redirect_uris of [['http://evil.example/cb'], ['javascript:alert(1)'], [], ['https://a.example/cb#frag']]) {
      const res = await o('/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'x', redirect_uris }) });
      expect(res.status, JSON.stringify(redirect_uris)).toBe(400);
    }
    const local = await o('/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'cli', redirect_uris: ['http://127.0.0.1:8123/cb'] }) });
    expect(local.status).toBe(201);
  });

  it('escapes the client name on the pairing page', async () => {
    const client = await register({ client_name: '<script>alert(1)</script>' });
    const { res } = await authorize(client.client_id, pkce().challenge);
    expect(res.body).not.toContain('<script>alert(1)</script>');
    expect(String(res.headers['content-security-policy'])).toContain("default-src 'none'");
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  it('authenticates confidential clients and locks out repeated bad secrets', async () => {
    srv = (await (async () => {
      await srv.cleanup();
      return startTestServer({ CC_MCP_OAUTH: 'true', CC_MCP_PUBLIC_URL: ISSUER, CC_MCP_AUTH_MAX_FAILURES: '3' });
    })());
    const client = await register({ token_endpoint_auth_method: 'client_secret_post' });
    expect(client.client_secret).toBeTruthy();
    const bad = () => o('/token', form({ grant_type: 'refresh_token', refresh_token: 'ccr_' + 'a'.repeat(43), client_id: client.client_id, client_secret: 'wrong' }));
    expect((await bad()).status).toBe(401);
    expect((await bad()).status).toBe(401);
    expect((await bad()).status).toBe(401);
    expect((await bad()).status).toBe(429);
    expect(srv.auditLog().filter((e) => e.event === 'auth_failure')).toHaveLength(3);
  });

  it('treats malformed Basic credentials as a failed client login, not a server error', async () => {
    const client = await register({ token_endpoint_auth_method: 'client_secret_basic' });
    const basic = (id: string, secret: string) => ({ ...form({ grant_type: 'refresh_token', refresh_token: 'x' }), headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64') } });
    const res = await o('/token', basic(client.client_id, '%E0%A4%A'));
    expect(res.status).toBe(401);
    expect(res.json).toMatchObject({ error: 'invalid_client' });
    const plus = await o('/token', basic(client.client_id, encodeURIComponent(client.client_secret!)));
    expect(plus.json).toMatchObject({ error: 'invalid_grant' });
  });
});
