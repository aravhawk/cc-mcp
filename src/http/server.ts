import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Audit } from '../audit.js';
import { LockoutTracker, SlidingWindowLimiter, type LimitResult } from '../auth/ratelimit.js';
import { OAuthService } from '../auth/oauth.js';
import type { AuthStore, Principal } from '../auth/store.js';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import { createMcpServer } from '../mcp/tools.js';
import { safeError } from '../redact.js';
import type { TaskManager } from '../tasks/manager.js';
import { BodyTooLargeError, clientIp, hostOf, looksLikeTunnel, readBody, sendJson } from './util.js';

export interface AppDeps {
  config: Config;
  authStore: AuthStore;
  manager: TaskManager;
  audit: Audit;
  log: Logger;
}

export interface App {
  server: Server;
  listen(): Promise<{ host: string; port: number }>;
  close(drainMs?: number): Promise<void>;
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
};

export function createApp(deps: AppDeps): App {
  const { config, authStore, manager, audit, log } = deps;
  const ipLimiter = new SlidingWindowLimiter(config.rateLimitPerMinute, 60_000);
  const tokenLimiter = new SlidingWindowLimiter(config.rateLimitPerMinute, 60_000);
  const lockout = new LockoutTracker({
    maxFailures: config.authMaxFailures,
    baseMs: 60_000,
    maxMs: 3_600_000,
  });
  const auditSeen = new Map<string, number>();
  let warnedTunnel = false;

  const auditThrottled = (key: string, event: string, fields: Record<string, unknown>): void => {
    const now = Date.now();
    if ((auditSeen.get(key) ?? 0) > now - 60_000) return;
    auditSeen.set(key, now);
    if (auditSeen.size > 5000) for (const [k, t] of auditSeen) if (t < now - 60_000) auditSeen.delete(k);
    audit.log(event, fields);
  };

  const recordFailure = (ip: string, reason: string, fields: Record<string, unknown> = {}): void => {
    const locked = lockout.fail(ip);
    audit.log('auth_failure', { ip, reason, ...fields });
    if (locked) audit.log('auth_lockout', { ip, retry_after_s: lockout.check(ip).retryAfterSec });
  };

  const oauth = config.oauth
    ? new OAuthService(config, authStore, audit, { isLocked: (ip) => lockout.check(ip), recordFailure })
    : undefined;

  const tooMany = (res: ServerResponse, limit: LimitResult): void =>
    sendJson(res, 429, { error: 'too_many_requests' }, { 'retry-after': String(limit.retryAfterSec) });

  const unauthorized = (res: ServerResponse, presented: boolean): void => {
    const meta = oauth ? `, resource_metadata="${oauth.resourceMetadataUrl()}"` : '';
    sendJson(
      res,
      401,
      { error: 'unauthorized' },
      { 'www-authenticate': `Bearer realm="cc-mcp"${presented ? ', error="invalid_token"' : ''}${meta}` },
    );
  };

  const authenticate = async (req: IncomingMessage, res: ServerResponse, ip: string): Promise<Principal | undefined> => {
    const locked = lockout.check(ip);
    if (!locked.allowed) {
      auditThrottled(`locked:${ip}`, 'auth_blocked', { ip, retry_after_s: locked.retryAfterSec });
      tooMany(res, locked);
      return undefined;
    }
    const header = req.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer\s+(\S+)$/i.exec(header) : null;
    if (!match) {
      recordFailure(ip, header ? 'malformed_authorization' : 'missing_token', { path: req.url?.split('?')[0], user_agent: req.headers['user-agent'] });
      unauthorized(res, false);
      return undefined;
    }
    const result = await authStore.verify(match[1] as string);
    if (!result.ok) {
      recordFailure(ip, `${result.reason}_token`, { path: req.url?.split('?')[0], user_agent: req.headers['user-agent'] });
      unauthorized(res, true);
      return undefined;
    }
    lockout.success(ip);
    const limit = tokenLimiter.hit(result.principal.tokenId);
    if (!limit.allowed) {
      auditThrottled(`tokrate:${result.principal.tokenId}`, 'rate_limited', { ip, token_id: result.principal.tokenId, token_label: result.principal.label });
      tooMany(res, limit);
      return undefined;
    }
    return result.principal;
  };

  const handleMcp = async (req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> => {
    const origin = req.headers.origin;
    if (origin && !config.allowedOrigins.includes(origin)) {
      audit.log('origin_rejected', { ip, origin });
      return sendJson(res, 403, { error: 'forbidden_origin' });
    }
    const principal = await authenticate(req, res, ip);
    if (!principal) return;
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return sendJson(res, 415, { error: 'unsupported_media_type' });

    let body: unknown;
    try {
      body = JSON.parse((await readBody(req, config.maxBodyBytes)).toString('utf8'));
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return sendJson(res, 413, { error: 'payload_too_large' }, { connection: 'close' });
      }
      return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
    }

    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const server = createMcpServer({ config, manager, log, principal, signal: abort.signal });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    (req as IncomingMessage & { auth?: unknown }).auth = { token: '', clientId: principal.tokenId, scopes: [], extra: { label: principal.label } };
    await transport.handleRequest(req as never, res, body);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    const ip = clientIp(req, config);
    if (!config.trustProxy && !warnedTunnel && looksLikeTunnel(req)) {
      warnedTunnel = true;
      log.warn('requests are arriving through a tunnel (CF-Connecting-IP from a loopback peer) but CC_MCP_TRUST_PROXY is not set: every client shares one IP for rate limiting and lockout, so one attacker can lock out everyone. Set CC_MCP_TRUST_PROXY=true.');
    }
    const url = new URL(req.url ?? '/', 'http://internal');

    if (!config.allowedHosts.includes(hostOf(req))) {
      auditThrottled(`host:${ip}`, 'host_rejected', { ip, host: (req.headers.host ?? '').slice(0, 100) });
      return sendJson(res, 421, { error: 'misdirected_request' });
    }
    const limit = ipLimiter.hit(ip);
    if (!limit.allowed) {
      auditThrottled(`rate:${ip}`, 'rate_limited', { ip });
      return tooMany(res, limit);
    }

    if (url.pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(res, 200, { status: 'ok' });
    }
    if (oauth && (await oauth.handle(req, res, url))) return;
    if (url.pathname === '/mcp') return handleMcp(req, res, ip);
    return sendJson(res, 404, { error: 'not_found' });
  };

  const server = createServer({ maxHeaderSize: 16_384 }, (req, res) => {
    const deadline = setTimeout(() => res.destroy(), (config.maxWaitSeconds + 60) * 1000);
    res.on('close', () => clearTimeout(deadline));
    handle(req, res).catch((err: unknown) => {
      log.error('request failed', { error: safeError(err) });
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
      else res.destroy();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = Math.min(15_000, server.requestTimeout);
  server.keepAliveTimeout = 5_000;
  server.timeout = (config.maxWaitSeconds + 30) * 1000;

  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          const addr = server.address();
          resolve({ host: config.host, port: typeof addr === 'object' && addr ? addr.port : config.port });
        });
      }),
    close: (drainMs = 10_000) =>
      new Promise((resolve) => {
        // Stop accepting, let in-flight requests finish, and only then cut whatever is still open.
        const force = setTimeout(() => server.closeAllConnections(), drainMs);
        server.close(() => {
          clearTimeout(force);
          resolve();
        });
        server.closeIdleConnections();
      }),
  };
}
