#!/usr/bin/env node
// Test double for the Claude Code CLI. Behaviour is driven by the prompt text.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

if (args[0] === '--version') {
  console.log('2.1.999 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth') process.exit(process.env.FAKE_CLAUDE_AUTH === 'no' ? 1 : 0);

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const prompt = Buffer.concat(chunks).toString('utf8');

if (process.env.FAKE_CLAUDE_LOG) {
  appendFileSync(
    process.env.FAKE_CLAUDE_LOG,
    JSON.stringify({
      args,
      prompt,
      cwd: process.cwd(),
      env: {
        keys: Object.keys(process.env).filter((k) => k.startsWith('CC_MCP_')),
        oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
        apiKey: process.env.ANTHROPIC_API_KEY ?? null,
        leaked: process.env.SERVER_SECRET ?? null,
      },
    }) + '\n',
  );
}

const session = flag('--session-id') ?? flag('--resume') ?? 'no-session';
const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
process.on('SIGTERM', () => {
  if (!prompt.includes('IGNORE_TERM')) process.exit(143);
});

if (prompt.includes('NULL_LINE')) out(null);
if (prompt.includes('INHERITED_PIPE')) {
  spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: ['ignore', 'inherit', 'inherit'] }).unref();
}

out({ type: 'system', subtype: 'init', session_id: session, model: flag('--model'), cwd: process.cwd() });

const sleep = /SLEEP:(\d+)/.exec(prompt);
if (sleep) {
  out({ type: 'assistant', session_id: session, message: { role: 'assistant', content: [{ type: 'text', text: 'sleeping' }] } });
  await new Promise((r) => setTimeout(r, Number(sleep[1])));
}
if (prompt.includes('STDERR_SECRET')) process.stderr.write('auth failed for ccm_' + 'A'.repeat(43) + ' and ' + ['sk', 'ant', 'oat01', 'abcdefghijkl'].join('-') + '\n');
if (prompt.includes('USAGE_LIMIT')) {
  out({ type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached|1767225600', session_id: session, total_cost_usd: 0, num_turns: 0 });
  process.exit(1);
}
const limitText = {
  LIMIT_5H: "You've hit your 5-hour limit · resets 10:20pm (America/Chicago)",
  LIMIT_WEEKLY: 'You\u2019ve hit your weekly limit · resets Dec 3, 10:20pm (America/Chicago)',
}[/LIMIT_(?:5H|WEEKLY)/.exec(prompt)?.[0] ?? ''];
if (limitText) {
  out({ type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error', result: limitText, session_id: session, total_cost_usd: 0, num_turns: 1 });
  process.exit(1);
}
if (prompt.includes('LIMIT_STRUCTURED')) {
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1798000000, rateLimitType: 'seven_day', isUsingOverage: false }, session_id: session });
  out({
    type: 'assistant',
    session_id: session,
    error: 'rate_limit',
    api_error: 'usage_limit_reached',
    is_api_error_message: true,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Request refused.' }] },
  });
  out({ type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error', result: 'Request refused.', session_id: session, total_cost_usd: 0, num_turns: 1 });
  process.exit(1);
}
if (prompt.includes('FAIL')) {
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom: simulated failure', session_id: session, total_cost_usd: 0.01, num_turns: 1 });
  process.exit(1);
}

out({
  type: 'assistant',
  session_id: session,
  message: { role: 'assistant', content: [{ type: 'text', text: 'Looking into it' }, { type: 'tool_use', id: 't1', name: 'WebSearch', input: { query: 'pelicans' } }] },
});
out({ type: 'user', session_id: session, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Pelicans are large water birds with a distinctive pouch.' }] } });
out({
  type: 'assistant',
  session_id: session,
  message: { role: 'assistant', content: [{ type: 'text', text: 'Answer: ' + prompt.trim().slice(0, 200) }] },
});
out({ type: 'result', subtype: 'success', is_error: false, result: 'Answer: ' + prompt.trim().slice(0, 200), session_id: session, total_cost_usd: 0.02, num_turns: 2, duration_ms: 5 });
process.exit(0);
