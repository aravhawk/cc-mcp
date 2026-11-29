import { parseArgs } from 'node:util';
import { parseDuration } from '../util/duration.js';
import { fail, openContext } from './context.js';

export async function tokenCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { label: { type: 'string', short: 'l' }, expires: { type: 'string' }, grace: { type: 'string' } },
  });
  const { store, audit } = openContext();
  const expiresInMs = values.expires ? parseDuration(values.expires) : undefined;
  const target = positionals[0];

  switch (sub) {
    case 'create': {
      const label = values.label ?? target;
      if (!label) fail('token create requires --label <name>');
      const { token, record } = await store.createToken(label, { expiresInMs });
      audit.log('token_created', { token_id: record.id, token_label: label, expires_at: record.expires_at });
      process.stderr.write(`Created token ${record.id} (label "${label}")${record.expires_at ? `, expires ${record.expires_at}` : ''}.\nStore it now: it cannot be shown again.\n`);
      process.stdout.write(token + '\n');
      return;
    }
    case 'list': {
      const tokens = await store.list();
      if (tokens.length === 0) return void process.stdout.write('no tokens\n');
      for (const t of tokens) {
        const status = t.revoked_at ? 'revoked' : t.expires_at && Date.parse(t.expires_at) <= Date.now() ? 'expired' : 'active';
        process.stdout.write(`${t.id}  ${status.padEnd(8)}  ${t.label.padEnd(24)}  created ${t.created_at}${t.expires_at ? `  expires ${t.expires_at}` : ''}\n`);
      }
      return;
    }
    case 'revoke': {
      if (!target) fail('token revoke requires a token id or label');
      const revoked = await store.revoke(target);
      if (revoked.length === 0) fail(`no active token matches "${target}"`);
      for (const t of revoked) audit.log('token_revoked', { token_id: t.id, token_label: t.label });
      process.stdout.write(`revoked ${revoked.map((t) => t.id).join(', ')}\n`);
      return;
    }
    case 'rotate': {
      if (!target) fail('token rotate requires a token id or label');
      const graceMs = values.grace ? parseDuration(values.grace) : 0;
      const { token, record, previous } = await store.rotate(target, { graceMs, expiresInMs });
      audit.log('token_rotated', { token_id: record.id, previous_token_id: previous.id, token_label: record.label, grace_ms: graceMs });
      process.stderr.write(`Rotated "${record.label}": new token ${record.id}; ${previous.id} ${graceMs ? `stays valid for ${values.grace}` : 'is revoked'}.\n`);
      process.stdout.write(token + '\n');
      return;
    }
    default:
      fail('usage: cc-mcp token <create|list|revoke|rotate>');
  }
}
