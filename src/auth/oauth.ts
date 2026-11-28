import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Audit } from '../audit.js';
import type { Config } from '../config.js';
import { BodyTooLargeError, clientIp, escapeHtml, readBody, sendHtml, sendJson } from '../http/util.js';
import { SlidingWindowLimiter, type LimitResult } from './ratelimit.js';
import { formatPairingCode, PAIRING_ALPHABET } from './pairing.js';
import { makeToken, sha256Hex, type AuthStore, type OAuthClient, type PendingAuth } from './store.js';

const ACCESS_TTL_MS = 3_600_000;
const REFRESH_TTL_MS = 30 * 86_400_000;
const PENDING_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 60_000;
const MAX_CLIENTS = 50;
const MAX_PENDING = 20;
const NO_STORE = { 'cache-control': 'no-store', pragma: 'no-cache' };

export interface OAuthHooks {
  isLocked(ip: string): LimitResult;
  recordFailure(ip: string, reason: string, fields?: Record<string, unknown>): void;
}

class OAuthError extends Error {
  constructor(
    readonly code: string,
    description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

function sha256B64Url(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function validRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 500) return false;
  try {
    const url = new URL(raw);
    if (url.hash) return false;
    return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
  } catch {
    return false;
  }
}

function cleanName(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : '';
  // eslint-disable-next-line no-control-regex
  const cleaned = text.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 100);
  return cleaned || 'unnamed client';
}

function labelFor(client: OAuthClient): string {
  const base = client.client_name.replace(/[^A-Za-z0-9._ -]/g, '').trim().slice(0, 40) || 'client';
  return `oauth:${base}:${client.client_id.slice(-6)}`;
}

/** OAuth 2.1 authorization server (DCR + PKCE + operator pairing) for MCP clients. Enabled with CC_MCP_OAUTH=true. */
export class OAuthService {
  private readonly registrations = new SlidingWindowLimiter(10, 3_600_000);
  private readonly issuer: string;

  constructor(
    private readonly config: Config,
    private readonly store: AuthStore,
    private readonly audit: Audit,
    private readonly hooks: OAuthHooks,
  ) {
    this.issuer = config.publicUrl as string;
  }

  resourceMetadataUrl(): string {
    return `${this.issuer}/.well-known/oauth-protected-resource`;
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const { pathname } = url;
    const method = req.method ?? 'GET';
    const ip = clientIp(req, this.config);
    try {
      if (method === 'GET' && (pathname === '/.well-known/oauth-protected-resource' || pathname === '/.well-known/oauth-protected-resource/mcp')) {
        sendJson(res, 200, { resource: `${this.issuer}/mcp`, authorization_servers: [this.issuer], bearer_methods_supported: ['header'], scopes_supported: ['mcp'] });
        return true;
      }
      if (method === 'GET' && pathname === '/.well-known/oauth-authorization-server') {
        sendJson(res, 200, {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          registration_endpoint: `${this.issuer}/register`,
          revocation_endpoint: `${this.issuer}/revoke`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
          scopes_supported: ['mcp'],
          authorization_response_iss_parameter_supported: true,
        });
        return true;
      }
      if (method === 'POST' && pathname === '/register') return await this.register(req, res, ip);
      if (method === 'GET' && pathname === '/authorize') return await this.authorize(res, url);
      if (method === 'GET' && pathname === '/authorize/status') return await this.status(res, url);
      if (method === 'POST' && pathname === '/token') return await this.token(req, res, ip);
      if (method === 'POST' && pathname === '/revoke') return await this.revoke(req, res);
      return false;
    } catch (err) {
      if (err instanceof OAuthError) {
        sendJson(res, err.status, { error: err.code, error_description: err.message }, NO_STORE);
        return true;
      }
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: 'invalid_request', error_description: 'request body too large' });
        return true;
      }
      throw err;
    }
  }

  private async register(req: IncomingMessage, res: ServerResponse, ip: string): Promise<boolean> {
    const limit = this.registrations.hit(ip);
    if (!limit.allowed) {
      sendJson(res, 429, { error: 'temporarily_unavailable', error_description: 'too many registrations' }, { 'retry-after': String(limit.retryAfterSec) });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse((await readBody(req, 16_384)).toString('utf8')) as Record<string, unknown>;
    } catch (err) {
      if (err instanceof BodyTooLargeError) throw err;
      throw new OAuthError('invalid_client_metadata', 'body must be JSON');
    }
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every(validRedirectUri)) {
      throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be 1-5 https URLs (http only for localhost) without fragments');
    }
    const method = body.token_endpoint_auth_method ?? 'none';
    if (method !== 'none' && method !== 'client_secret_post' && method !== 'client_secret_basic') {
      throw new OAuthError('invalid_client_metadata', 'unsupported token_endpoint_auth_method');
    }
    const secret = method === 'none' ? undefined : randomBytes(32).toString('base64url');
    const client: OAuthClient = {
      client_id: `ccc_${randomBytes(12).toString('hex')}`,
      client_name: cleanName(body.client_name),
      redirect_uris: uris as string[],
      auth_method: method,
      ...(secret ? { secret_hash: sha256Hex(secret) } : {}),
      created_at: new Date().toISOString(),
    };
    await this.store.mutate((state) => {
      if (state.clients.length >= MAX_CLIENTS) {
        const live = new Set(state.tokens.filter((t) => !t.revoked_at).map((t) => t.client_id));
        const idle = state.clients.filter((c) => !live.has(c.client_id));
        const oldest = idle.sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
        if (!oldest) throw new OAuthError('temporarily_unavailable', 'client registration limit reached', 503);
        state.clients = state.clients.filter((c) => c.client_id !== oldest.client_id);
      }
      state.clients.push(client);
    });
    this.audit.log('oauth_client_registered', { ip, client_id: client.client_id, client_name: client.client_name });
    sendJson(
      res,
      201,
      {
        client_id: client.client_id,
        ...(secret ? { client_secret: secret } : {}),
        client_name: client.client_name,
        redirect_uris: client.redirect_uris,
        token_endpoint_auth_method: client.auth_method,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        client_id_issued_at: Math.floor(Date.parse(client.created_at) / 1000),
      },
      NO_STORE,
    );
    return true;
  }

  private errorPage(res: ServerResponse, message: string): boolean {
    sendHtml(
      res,
      400,
      `<!doctype html><meta charset="utf-8"><title>cc-mcp</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto"><h1>Authorization failed</h1><p>${escapeHtml(message)}</p></body>`,
      { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'cache-control': 'no-store' },
    );
    return true;
  }

  private async authorize(res: ServerResponse, url: URL): Promise<boolean> {
    const q = url.searchParams;
    const client = (await this.store.read()).clients.find((c) => c.client_id === q.get('client_id'));
    if (!client) return this.errorPage(res, 'Unknown client_id. The client must register first.');
    const redirectUri = q.get('redirect_uri') ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : null);
    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) return this.errorPage(res, 'redirect_uri does not match a registered URI.');
    if (q.get('response_type') !== 'code') return this.errorPage(res, 'response_type must be "code".');
    const challenge = q.get('code_challenge');
    if (!challenge || q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return this.errorPage(res, 'PKCE with code_challenge_method=S256 is required.');
    }
    const resource = q.get('resource');
    if (resource && resource.replace(/\/$/, '') !== `${this.issuer}/mcp` && resource.replace(/\/$/, '') !== this.issuer) {
      return this.errorPage(res, 'Unknown resource.');
    }
    const state = q.get('state') ?? undefined;
    if (state && state.length > 512) return this.errorPage(res, 'state is too long.');

    const code = Array.from({ length: 8 }, () => PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)]).join('');
    const now = Date.now();
    const pending: PendingAuth = {
      id: randomBytes(16).toString('hex'),
      pairing_code: code,
      client_id: client.client_id,
      redirect_uri: redirectUri,
      ...(state ? { state } : {}),
      code_challenge: challenge,
      ...(q.get('scope') ? { scope: (q.get('scope') as string).slice(0, 200) } : {}),
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + PENDING_TTL_MS).toISOString(),
      status: 'pending',
    };
    const created = await this.store.mutate((s) => {
      const live = s.pending.filter((p) => p.status === 'pending' && Date.parse(p.expires_at) > now);
      if (live.length >= MAX_PENDING) return false;
      s.pending.push(pending);
      return true;
    });
    if (!created) return this.errorPage(res, 'Too many pending authorizations. Try again in a few minutes.');
    this.audit.log('oauth_authorize_started', { client_id: client.client_id, client_name: client.client_name });

    const nonce = randomBytes(16).toString('base64');
    sendHtml(res, 200, this.pairingPage(client, redirectUri, formatPairingCode(code), pending.id, nonce), {
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    });
    return true;
  }

  private pairingPage(client: OAuthClient, redirectUri: string, code: string, id: string, nonce: string): string {
    const host = new URL(redirectUri).host;
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pair with cc-mcp</title>
<style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;line-height:1.5}code{background:#eee;padding:.15rem .4rem;border-radius:4px}.code{font-size:2rem;letter-spacing:.2rem;font-family:ui-monospace,monospace;margin:1rem 0}.muted{color:#666}</style></head>
<body><h1>Approve "${escapeHtml(client.client_name)}"?</h1>
<p>This client (redirecting to <strong>${escapeHtml(host)}</strong>) wants access to your cc-mcp server.</p>
<p>On the machine running cc-mcp, run:</p>
<div class="code">${escapeHtml(code)}</div>
<p><code>cc-mcp pair ${escapeHtml(code)}</code></p>
<p class="muted" id="s">Waiting for approval (expires in 10 minutes)…</p>
<noscript><p>JavaScript is required to finish automatically. After approving, reload this page is not enough; restart the connection from your client.</p></noscript>
<script nonce="${nonce}">
const id=${JSON.stringify(id)};const el=document.getElementById('s');
async function poll(){try{const r=await fetch('/authorize/status?id='+id,{cache:'no-store'});const j=await r.json();
if(j.redirect){el.textContent='Approved. Redirecting…';location.assign(j.redirect);return}
if(j.status==='expired'){el.textContent='This request expired. Start again from your client.';return}
if(j.status==='done'){el.textContent='Done. You can close this tab.';return}}catch(e){}setTimeout(poll,2000)}poll();
</script></body></html>`;
  }

  private async status(res: ServerResponse, url: URL): Promise<boolean> {
    const id = url.searchParams.get('id') ?? '';
    if (!/^[0-9a-f]{32}$/.test(id)) {
      sendJson(res, 200, { status: 'expired' }, NO_STORE);
      return true;
    }
    const now = Date.now();
    const outcome = await this.store.mutate((state) => {
      const pending = state.pending.find((p) => p.id === id);
      if (!pending || Date.parse(pending.expires_at) <= now) return { status: 'expired' } as const;
      if (pending.status === 'pending') return { status: 'pending' } as const;
      const target = new URL(pending.redirect_uri);
      target.searchParams.set('iss', this.issuer);
      if (pending.state) target.searchParams.set('state', pending.state);
      if (pending.status === 'denied') {
        target.searchParams.set('error', 'access_denied');
        pending.status = 'completed';
        return { status: 'denied', redirect: target.toString() } as const;
      }
      if (pending.status !== 'approved') return { status: 'done' } as const;
      const code = randomBytes(32).toString('base64url');
      pending.status = 'code_issued';
      pending.code_hash = sha256Hex(code);
      pending.code_expires_at = new Date(now + CODE_TTL_MS).toISOString();
      target.searchParams.set('code', code);
      return { status: 'approved', redirect: target.toString() } as const;
    });
    sendJson(res, 200, outcome, NO_STORE);
    return true;
  }

  private async authenticateClient(req: IncomingMessage, form: URLSearchParams, ip: string): Promise<OAuthClient> {
    let clientId = form.get('client_id') ?? '';
    let secret = form.get('client_secret') ?? undefined;
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization ?? '');
    if (basic) {
      const [id, ...rest] = Buffer.from(basic[1] as string, 'base64').toString('utf8').split(':');
      clientId = decodeURIComponent(id ?? '');
      secret = decodeURIComponent(rest.join(':'));
    }
    const client = (await this.store.read()).clients.find((c) => c.client_id === clientId);
    const failed = (reason: string): never => {
      this.hooks.recordFailure(ip, reason, { client_id: clientId.slice(0, 40) });
      throw new OAuthError('invalid_client', 'client authentication failed', 401);
    };
    if (!client) return failed('oauth_unknown_client');
    if (client.auth_method !== 'none') {
      if (!secret || !client.secret_hash || !safeEqual(sha256Hex(secret), client.secret_hash)) return failed('oauth_bad_client_secret');
    }
    return client;
  }

  private async token(req: IncomingMessage, res: ServerResponse, ip: string): Promise<boolean> {
    const lock = this.hooks.isLocked(ip);
    if (!lock.allowed) {
      sendJson(res, 429, { error: 'temporarily_unavailable', error_description: 'too many failed attempts' }, { 'retry-after': String(lock.retryAfterSec) });
      return true;
    }
    const form = new URLSearchParams((await readBody(req, 16_384)).toString('utf8'));
    const client = await this.authenticateClient(req, form, ip);
    const grant = form.get('grant_type');
    const invalidGrant = (reason: string): never => {
      this.hooks.recordFailure(ip, reason, { client_id: client.client_id });
      throw new OAuthError('invalid_grant', 'invalid, expired or already used grant');
    };

    if (grant === 'authorization_code') {
      const code = form.get('code') ?? '';
      const verifier = form.get('code_verifier') ?? '';
      const redirectUri = form.get('redirect_uri');
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) throw new OAuthError('invalid_request', 'code_verifier is required');
      const codeHash = sha256Hex(code);
      const now = Date.now();
      const issued = await this.store.mutate((state) => {
        const pending = state.pending.find((p) => p.code_hash === codeHash);
        if (!pending || pending.client_id !== client.client_id) return { error: 'unknown' } as const;
        if (pending.status !== 'code_issued') {
          const revoked = new Date().toISOString();
          for (const t of state.tokens) if (t.family === pending.id && !t.revoked_at) t.revoked_at = revoked;
          return { error: 'reused' } as const;
        }
        pending.status = 'completed';
        if (Date.parse(pending.code_expires_at ?? '') <= now) return { error: 'expired' } as const;
        if ((redirectUri ?? pending.redirect_uri) !== pending.redirect_uri) return { error: 'redirect' } as const;
        if (!safeEqual(sha256B64Url(verifier), pending.code_challenge)) return { error: 'pkce' } as const;
        const access = makeToken(labelFor(client), 'oauth_access', { expiresInMs: ACCESS_TTL_MS, clientId: client.client_id, family: pending.id });
        const refresh = makeToken(labelFor(client), 'oauth_refresh', { expiresInMs: REFRESH_TTL_MS, clientId: client.client_id, family: pending.id });
        state.tokens.push(access.record, refresh.record);
        return { access: access.token, refresh: refresh.token, scope: pending.scope } as const;
      });
      if ('error' in issued) return invalidGrant(`oauth_code_${issued.error}`);
      this.audit.log('oauth_token_issued', { client_id: client.client_id, client_name: client.client_name, grant });
      return this.tokenResponse(res, issued.access, issued.refresh, issued.scope);
    }

    if (grant === 'refresh_token') {
      const refreshHash = sha256Hex(form.get('refresh_token') ?? '');
      const now = Date.now();
      const issued = await this.store.mutate((state) => {
        const old = state.tokens.find((t) => t.kind === 'oauth_refresh' && t.hash === refreshHash && t.client_id === client.client_id);
        if (!old) return { error: 'unknown' } as const;
        const at = new Date().toISOString();
        if (old.revoked_at) {
          for (const t of state.tokens) if (t.family === old.family && !t.revoked_at) t.revoked_at = at;
          return { error: 'reused' } as const;
        }
        if (old.expires_at && Date.parse(old.expires_at) <= now) return { error: 'expired' } as const;
        old.revoked_at = at;
        const access = makeToken(old.label, 'oauth_access', { expiresInMs: ACCESS_TTL_MS, clientId: client.client_id, family: old.family });
        const refresh = makeToken(old.label, 'oauth_refresh', { expiresInMs: REFRESH_TTL_MS, clientId: client.client_id, family: old.family });
        state.tokens.push(access.record, refresh.record);
        return { access: access.token, refresh: refresh.token } as const;
      });
      if ('error' in issued) return invalidGrant(`oauth_refresh_${issued.error}`);
      this.audit.log('oauth_token_issued', { client_id: client.client_id, client_name: client.client_name, grant });
      return this.tokenResponse(res, issued.access, issued.refresh);
    }

    throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  }

  private tokenResponse(res: ServerResponse, access: string, refresh: string, scope?: string): boolean {
    sendJson(
      res,
      200,
      { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: scope ?? 'mcp' },
      NO_STORE,
    );
    return true;
  }

  private async revoke(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const form = new URLSearchParams((await readBody(req, 16_384)).toString('utf8'));
    const hash = sha256Hex(form.get('token') ?? '');
    await this.store.mutate((state) => {
      const hit = state.tokens.find((t) => t.hash === hash && t.kind !== 'bearer');
      if (!hit) return;
      const at = new Date().toISOString();
      for (const t of state.tokens) if (t.family === hit.family && !t.revoked_at) t.revoked_at = at;
    });
    res.writeHead(200, NO_STORE).end();
    return true;
  }
}
