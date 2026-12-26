import { existsSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer, waitFor, type TestServer, type ToolClient } from './helpers.js';

describe('research mode and task lifecycle', () => {
  let srv: TestServer;
  let c: ToolClient;

  beforeAll(async () => {
    srv = await startTestServer({ CC_MCP_MAX_CONCURRENT: '2' });
    c = await srv.client(await srv.token('tester'));
  });
  afterAll(async () => {
    await srv.cleanup();
  });

  it('lists all tools', async () => {
    const tools = await c.raw.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(
      ['ask', 'cancel_task', 'get_events', 'get_task', 'list_tasks', 'search_tasks', 'send_message', 'start_task', 'update_task', 'wait_task'].sort(),
    );
  });

  it('runs a repo-less task in a managed scratch dir and returns the final text', async () => {
    const started = await c.call('start_task', { prompt: 'Summarise pelican facts', name: 'Pelican study', tags: ['birds'] });
    expect(started.isError).toBe(false);
    const id = started.data.id as string;
    expect(started.data.workspace).toBe('research');

    const done = await c.call('wait_task', { task_id: id, timeout_seconds: 20 });
    expect(done.data.state).toBe('completed');
    expect(done.data.timed_out).toBe(false);
    expect(done.data.result).toContain('Answer: Summarise pelican facts');
    expect(done.data.cwd.startsWith(srv.config.researchDir)).toBe(true);
    expect(existsSync(done.data.cwd)).toBe(true);
    expect(readdirSync(srv.config.researchDir).some((d) => d.startsWith(id))).toBe(true);
    expect(done.data.cost_usd).toBeGreaterThan(0);

    const call = srv.claudeCalls().find((x) => x.prompt.includes('Summarise pelican facts'))!;
    expect(call.cwd).toBe(done.data.cwd);
    expect(call.args).toContain('--output-format');
    expect(call.args[call.args.indexOf('--output-format') + 1]).toBe('stream-json');
    expect(call.args).toContain('--session-id');
    expect(call.args[call.args.indexOf('--tools') + 1]).toBe('WebSearch,WebFetch,Read,Write,Edit,Glob,Grep');
    expect(call.args).toContain('--strict-mcp-config');
    expect(call.args).not.toContain('--bare');
    expect(call.args).not.toContain('--dangerously-skip-permissions');
    expect(call.args[call.args.indexOf('--effort') + 1]).toBe('high');
    expect(call.args[call.args.indexOf('--model') + 1]).toBe('opus');
    expect(call.args[call.args.indexOf('--allowedTools') + 1]).toBe('WebSearch,WebFetch,Read,Write,Edit,Glob,Grep');
    expect(call.args.join(' ')).not.toContain('Summarise pelican facts');
  });

  it('pages the transcript', async () => {
    const { data: started } = await c.call('start_task', { prompt: 'page me' });
    await c.call('wait_task', { task_id: started.id, timeout_seconds: 20 });
    const first = await c.call('get_events', { task_id: started.id, limit: 3 });
    expect(first.data.events).toHaveLength(3);
    expect(first.data.has_more).toBe(true);
    const second = await c.call('get_events', { task_id: started.id, after: first.data.next_after, limit: 50 });
    expect(second.data.events[0].seq).toBe(first.data.next_after + 1);
    expect(second.data.has_more).toBe(false);
    const results = await c.call('get_events', { task_id: started.id, types: ['result'] });
    expect(results.data.events).toHaveLength(1);
    expect(results.data.events[0].result).toContain('Answer: page me');
    const tail = await c.call('get_events', { task_id: started.id, tail: true, limit: 2 });
    expect(tail.data.events).toHaveLength(2);
    const raw = await c.call('get_events', { task_id: started.id, format: 'raw', limit: 1 });
    expect(raw.data.events[0].event.type).toBe('cc_mcp');
  });

  it('renames and retags a task without moving its directory', async () => {
    const { data: started } = await c.call('start_task', { prompt: 'rename me', name: 'old name', tags: ['a', 'b'] });
    await c.call('wait_task', { task_id: started.id, timeout_seconds: 20 });
    const renamed = await c.call('update_task', { task_id: started.id, name: 'new name', add_tags: ['c'], remove_tags: ['a'] });
    expect(renamed.data.name).toBe('new name');
    expect(renamed.data.tags).toEqual(['b', 'c']);
    expect(renamed.data.cwd).toBe(started.cwd);
    const found = await c.call('list_tasks', { tag: 'c' });
    expect(found.data.tasks.map((t: { id: string }) => t.id)).toContain(started.id);
    const cleared = await c.call('update_task', { task_id: started.id, name: '' });
    expect(cleared.data.name).toBeNull();
    const bad = await c.call('update_task', { task_id: started.id, tags: ['bad tag!'] });
    expect(bad.isError).toBe(true);
    expect(srv.auditLog().some((e) => e.event === 'task_update' && e.task === started.id)).toBe(true);
  });

  it('searches names, results and transcripts', async () => {
    const { data: started } = await c.call('start_task', { prompt: 'zebracrossing analysis', name: 'Quokka report', tags: ['marsupial'] });
    await c.call('wait_task', { task_id: started.id, timeout_seconds: 20 });
    const byName = await c.call('search_tasks', { query: 'quokka' });
    expect(byName.data.results[0].id).toBe(started.id);
    const byTranscript = await c.call('search_tasks', { query: '"distinctive pouch" zebracrossing' });
    expect(byTranscript.data.results.map((r: { id: string }) => r.id)).toContain(started.id);
    expect(byTranscript.data.results[0].snippets.length).toBeGreaterThan(0);
    for (const query of ['"report marsupial"', '"marsupial\nzebracrossing"']) {
      const acrossFields = await c.call('search_tasks', { query });
      expect(acrossFields.data.results).toHaveLength(0);
    }
    const none = await c.call('search_tasks', { query: 'nonexistentterm12345' });
    expect(none.data.results).toHaveLength(0);
  });

  it('ask blocks and returns the result', async () => {
    const res = await c.call('ask', { prompt: 'quick question', timeout_seconds: 20 });
    expect(res.data.state).toBe('completed');
    expect(res.data.result).toContain('Answer: quick question');
  });

  it('resumes a finished task in the same session', async () => {
    const { data: started } = await c.call('start_task', { prompt: 'first turn' });
    const first = await c.call('wait_task', { task_id: started.id, timeout_seconds: 20 });
    expect(first.data.state).toBe('completed');
    const sent = await c.call('send_message', { task_id: started.id, message: 'second turn' });
    expect(sent.data.action).toBe('resumed');
    const second = await waitFor(async () => {
      const r = await c.call('wait_task', { task_id: started.id, timeout_seconds: 5 });
      return r.data.state === 'completed' && r.data.turns === 2 ? r.data : false;
    });
    expect(second.result).toContain('Answer: second turn');
    const calls = srv.claudeCalls().filter((x) => x.cwd === first.data.cwd);
    expect(calls).toHaveLength(2);
    const sessionId = first.data.session_id;
    expect(calls[0]!.args[calls[0]!.args.indexOf('--session-id') + 1]).toBe(sessionId);
    expect(calls[1]!.args[calls[1]!.args.indexOf('--resume') + 1]).toBe(sessionId);
    expect(calls[1]!.args).not.toContain('--session-id');
    const joinFinished = await c.call('send_message', { task_id: started.id, message: 'x', mode: 'join' });
    expect(joinFinished.isError).toBe(true);
  });

  it('joins a running task and runs the message after the current turn', async () => {
    const { data: started } = await c.call('start_task', { prompt: 'SLEEP:600 long one' });
    await waitFor(() => srv.claudeCalls().some((x) => x.prompt.includes('long one')));
    const sent = await c.call('send_message', { task_id: started.id, message: 'follow up please', mode: 'join' });
    expect(sent.data.action).toBe('queued_for_next_turn');
    const early = await c.call('send_message', { task_id: started.id, message: 'x', mode: 'resume' });
    expect(early.isError).toBe(true);
    const done = await waitFor(async () => {
      const r = await c.call('wait_task', { task_id: started.id, timeout_seconds: 5 });
      return r.data.state === 'completed' && r.data.turns === 2 ? r.data : false;
    });
    expect(done.result).toContain('follow up please');
  });

  it('interrupts a running turn and continues with the new message', async () => {
    const { data: started } = await c.call('start_task', { prompt: 'SLEEP:60000 never finishes' });
    await waitFor(async () => (await c.call('get_task', { task_id: started.id })).data.state === 'running');
    await waitFor(() => srv.claudeCalls().some((x) => x.prompt.includes('never finishes')));
    const sent = await c.call('send_message', { task_id: started.id, message: 'change of plans', mode: 'interrupt' });
    expect(sent.data.action).toBe('interrupting');
    const done = await c.call('wait_task', { task_id: started.id, timeout_seconds: 30 });
    expect(done.data.state).toBe('completed');
    expect(done.data.result).toContain('change of plans');
    expect(done.data.turns).toBe(2);
  });

  it('cancels a running task and can resume it afterwards', async () => {
    const { data: started } = await c.call('start_task', { prompt: 'SLEEP:60000 cancel me' });
    await waitFor(async () => (await c.call('get_task', { task_id: started.id })).data.state === 'running');
    await waitFor(() => srv.claudeCalls().some((x) => x.prompt.includes('cancel me')));
    const cancelled = await c.call('cancel_task', { task_id: started.id });
    expect(cancelled.data.state).toBe('cancelled');
    const again = await c.call('cancel_task', { task_id: started.id });
    expect(again.data.note).toContain('already finished');
    expect(srv.auditLog().some((e) => e.event === 'task_cancel' && e.task === started.id)).toBe(true);
    await c.call('send_message', { task_id: started.id, message: 'carry on' });
    const resumed = await waitFor(async () => {
      const r = await c.call('wait_task', { task_id: started.id, timeout_seconds: 5 });
      return r.data.state === 'completed' ? r.data : false;
    });
    expect(resumed.result).toContain('carry on');
  });

  it('records failures with a redacted error', async () => {
    const { data: started } = await c.call('start_task', { prompt: 'FAIL STDERR_SECRET' });
    const done = await c.call('wait_task', { task_id: started.id, timeout_seconds: 20 });
    expect(done.data.state).toBe('failed');
    expect(done.data.error).toContain('boom');
    expect(JSON.stringify(done.data)).not.toContain('ccm_AAAA');
  });

  it('returns user-facing errors for unknown tasks and bad input', async () => {
    const missing = await c.call('get_task', { task_id: 't_doesnotexist1' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('not found');
    const model = await c.call('start_task', { prompt: 'x', model: 'gpt-4' });
    expect(model.isError).toBe(true);
    const traversal = await c.call('get_task', { task_id: '../../etc/passwd' });
    expect(traversal.isError).toBe(true);
  });

  it('keeps tasks private to the token that created them', async () => {
    const other = await srv.client(await srv.token('someone-else'));
    const { data: started } = await c.call('start_task', { prompt: 'private work', name: 'private' });
    const peek = await other.call('get_task', { task_id: started.id });
    expect(peek.isError).toBe(true);
    expect((await other.call('list_tasks')).data.tasks.map((t: { id: string }) => t.id)).not.toContain(started.id);
    expect((await other.call('search_tasks', { query: 'private' })).data.results).toHaveLength(0);
    expect((await other.call('cancel_task', { task_id: started.id })).isError).toBe(true);
    await c.call('wait_task', { task_id: started.id, timeout_seconds: 20 });
  });
});
