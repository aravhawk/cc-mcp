import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, withLock, writeJsonAtomic } from '../util/fs.js';

export type TokenKind = 'bearer' | 'oauth_access' | 'oauth_refresh';

export interface TokenRecord {
  id: string;
  kind: TokenKind;
  label: string;
  hash: string;
  created_at: string;
  expires_at?: string;
  revoked_at?: string;
  client_id?: string;
  family?: string;
  rotated_to?: string;
}

export interface OAuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  auth_method: 'none' | 'client_secret_post' | 'client_secret_basic';
  secret_hash?: string;
  created_at: string;
}

export interface PendingAuth {
  id: string;
  pairing_code: string;
  client_id: string;
  redirect_uri: string;
  state?: string;
  code_challenge: string;
  scope?: string;
  resource?: string;
  created_at: string;
  expires_at: string;
  status: 'pending' | 'approved' | 'denied' | 'code_issued' | 'completed';
  code_hash?: string;
  code_expires_at?: string;
}

export interface AuthState {
  version: 1;
  tokens: TokenRecord[];
  clients: OAuthClient[];
  pending: PendingAuth[];
}

export interface Principal {
  tokenId: string;
  label: string;
  kind: TokenKind;
}

export type VerifyResult =
  | { ok: true; principal: Principal; record: TokenRecord }
  | { ok: false; reason: 'malformed' | 'invalid' | 'revoked' | 'expired' };

const TOKEN_PREFIX: Record<TokenKind, string> = { bearer: 'ccm_', oauth_access: 'cca_', oauth_refresh: 'ccr_' };
const TOKEN_SHAPE = /^cc[mar]_[A-Za-z0-9_-]{43}$/;
const LABEL_SHAPE = /^[A-Za-z0-9._:@ -]{1,64}$/;
export const LABEL_RULE = '1-64 characters of letters, digits, space or . _ : @ -';
export const isValidLabel = (label: string): boolean => LABEL_SHAPE.test(label);

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function randomToken(kind: TokenKind): string {
  return TOKEN_PREFIX[kind] + randomBytes(32).toString('base64url');
}

export function makeToken(
  label: string,
  kind: TokenKind,
  opts: { expiresInMs?: number; clientId?: string; family?: string } = {},
): { token: string; record: TokenRecord } {
  if (!LABEL_SHAPE.test(label)) throw new Error(`label must be ${LABEL_RULE}`);
  const token = randomToken(kind);
  const record: TokenRecord = {
    id: `tok_${randomBytes(5).toString('hex')}`,
    kind,
    label,
    hash: sha256Hex(token),
    created_at: new Date().toISOString(),
    ...(opts.expiresInMs ? { expires_at: new Date(Date.now() + opts.expiresInMs).toISOString() } : {}),
    ...(opts.clientId ? { client_id: opts.clientId } : {}),
    ...(opts.family ? { family: opts.family } : {}),
  };
  return { token, record };
}

const emptyState = (): AuthState => ({ version: 1, tokens: [], clients: [], pending: [] });

export class AuthStore {
  readonly file: string;
  private cache?: { sig: string; state: AuthState };

  constructor(dataDir: string) {
    this.file = join(dataDir, 'state', 'auth.json');
  }

  private async signature(): Promise<string> {
    try {
      const info = await stat(this.file);
      return `${info.ino}:${info.size}:${info.mtimeMs}`;
    } catch {
      return 'missing';
    }
  }

  async read(): Promise<AuthState> {
    const sig = await this.signature();
    if (this.cache?.sig === sig) return this.cache.state;
    const state = (await readJson<AuthState>(this.file)) ?? emptyState();
    this.cache = { sig, state };
    return state;
  }

  /** Locked read-modify-write; safe across the server and CLI processes. */
  async mutate<T>(fn: (state: AuthState) => T): Promise<T> {
    return withLock(this.file, async () => {
      const state = (await readJson<AuthState>(this.file)) ?? emptyState();
      const result = fn(state);
      prune(state);
      await writeJsonAtomic(this.file, state);
      this.cache = undefined;
      return result;
    });
  }

  async createToken(label: string, opts: { expiresInMs?: number; kind?: TokenKind; clientId?: string; family?: string } = {}) {
    const made = makeToken(label, opts.kind ?? 'bearer', opts);
    await this.mutate((s) => void s.tokens.push(made.record));
    return made;
  }

  async verify(presented: string, now = Date.now()): Promise<VerifyResult> {
    if (!TOKEN_SHAPE.test(presented)) return { ok: false, reason: 'malformed' };
    const state = await this.read();
    const target = Buffer.from(sha256Hex(presented), 'hex');
    let match: TokenRecord | undefined;
    for (const record of state.tokens) {
      const candidate = Buffer.from(record.hash, 'hex');
      if (candidate.length === target.length && timingSafeEqual(candidate, target)) match = record;
    }
    if (!match || match.kind === 'oauth_refresh') return { ok: false, reason: 'invalid' };
    if (match.revoked_at) return { ok: false, reason: 'revoked' };
    if (match.expires_at && Date.parse(match.expires_at) <= now) return { ok: false, reason: 'expired' };
    return { ok: true, record: match, principal: { tokenId: match.id, label: match.label, kind: match.kind } };
  }

  async list(): Promise<TokenRecord[]> {
    return (await this.read()).tokens.filter((t) => t.kind === 'bearer');
  }

  /** Revokes bearer tokens by id or label. Returns the revoked records. */
  async revoke(idOrLabel: string): Promise<TokenRecord[]> {
    return this.mutate((s) => {
      const hits = s.tokens.filter((t) => t.kind === 'bearer' && !t.revoked_at && (t.id === idOrLabel || t.label === idOrLabel));
      const at = new Date().toISOString();
      for (const t of hits) t.revoked_at = at;
      return hits.map((t) => ({ ...t }));
    });
  }

  /** Issues a replacement for a bearer token (same label). The old token dies after graceMs (default: immediately). */
  async rotate(idOrLabel: string, opts: { graceMs?: number; expiresInMs?: number } = {}) {
    const old = (await this.read()).tokens.filter((t) => t.kind === 'bearer' && !t.revoked_at && (t.id === idOrLabel || t.label === idOrLabel));
    if (old.length === 0) throw new Error(`no active token matches "${idOrLabel}"`);
    if (old.length > 1) throw new Error(`"${idOrLabel}" matches ${old.length} active tokens; use a token id`);
    const prior = old[0] as TokenRecord;
    const fresh = await this.createToken(prior.label, { expiresInMs: opts.expiresInMs });
    const graceMs = opts.graceMs ?? 0;
    await this.mutate((s) => {
      const target = s.tokens.find((t) => t.id === prior.id);
      if (!target) return;
      target.rotated_to = fresh.record.id;
      if (graceMs > 0) {
        const until = new Date(Date.now() + graceMs).toISOString();
        if (!target.expires_at || target.expires_at > until) target.expires_at = until;
      } else {
        target.revoked_at = new Date().toISOString();
      }
    });
    return { ...fresh, previous: prior };
  }
}

function prune(state: AuthState, now = Date.now()): void {
  const gone = (iso?: string, graceMs = 7 * 86_400_000) => iso !== undefined && Date.parse(iso) + graceMs < now;
  state.tokens = state.tokens.filter((t) => !(t.kind !== 'bearer' && (gone(t.expires_at) || gone(t.revoked_at))));
  state.pending = state.pending.filter((p) => !gone(p.expires_at, 3_600_000));
}
