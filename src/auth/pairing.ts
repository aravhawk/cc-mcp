import type { AuthStore, OAuthClient, PendingAuth } from './store.js';

export const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface PendingView {
  pending: PendingAuth;
  client?: OAuthClient;
}

export const formatPairingCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;

export const normalizePairingCode = (input: string): string => input.toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function listPending(store: AuthStore, now = Date.now()): Promise<PendingView[]> {
  const state = await store.read();
  return state.pending
    .filter((p) => p.status === 'pending' && Date.parse(p.expires_at) > now)
    .map((pending) => ({ pending, client: state.clients.find((c) => c.client_id === pending.client_id) }));
}

/** Records the operator's decision; the browser page waiting on /authorize/status picks it up. */
export async function decidePairing(store: AuthStore, codeInput: string, decision: 'approved' | 'denied', now = Date.now()): Promise<PendingView> {
  const code = normalizePairingCode(codeInput);
  return store.mutate((state) => {
    const pending = state.pending.find((p) => p.pairing_code === code && p.status === 'pending' && Date.parse(p.expires_at) > now);
    if (!pending) throw new Error('no pending authorization with that pairing code (it may have expired)');
    pending.status = decision;
    return { pending: { ...pending }, client: state.clients.find((c) => c.client_id === pending.client_id) };
  });
}
