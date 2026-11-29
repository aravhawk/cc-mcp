import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { decidePairing, formatPairingCode, listPending, normalizePairingCode } from '../auth/pairing.js';
import { fail, openContext } from './context.js';

export async function pairCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { deny: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } } });
  const { store, audit } = openContext();
  const pending = await listPending(store);
  const code = positionals[0];

  if (!code) {
    if (pending.length === 0) return void process.stdout.write('no pending pairing requests\n');
    for (const { pending: p, client } of pending) {
      process.stdout.write(`${formatPairingCode(p.pairing_code)}  "${client?.client_name ?? 'unknown'}"  redirects to ${new URL(p.redirect_uri).host}  created ${p.created_at}\n`);
    }
    return;
  }

  const match = pending.find((p) => p.pending.pairing_code === normalizePairingCode(code));
  if (!match) fail('no pending authorization with that pairing code (it may have expired)');
  process.stdout.write(`Client:    ${match.client?.client_name ?? 'unknown'}\nRedirect:  ${match.pending.redirect_uri}\nRequested: ${match.pending.created_at}\n`);

  const decision = values.deny ? 'denied' : 'approved';
  if (!values.yes) {
    if (!process.stdin.isTTY) fail('refusing to decide non-interactively; pass --yes');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`${values.deny ? 'Deny' : 'Approve'} this client? [y/N] `);
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) fail('cancelled');
  }
  await decidePairing(store, code, decision);
  audit.log(`oauth_pairing_${decision}`, { client_id: match.pending.client_id, client_name: match.client?.client_name });
  process.stdout.write(decision === 'approved' ? 'approved: the client will finish connecting within a few seconds\n' : 'denied\n');
}
