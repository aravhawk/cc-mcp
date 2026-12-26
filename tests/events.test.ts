import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EventLog } from '../src/tasks/eventlog.js';
import { pageEvents } from '../src/tasks/events.js';
import { newTaskId, TaskStore } from '../src/tasks/store.js';

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function storeWithEvents(count: number): Promise<{ store: TaskStore; id: string }> {
  dir = await mkdtemp(join(tmpdir(), 'cc-mcp-events-'));
  const store = new TaskStore(dir);
  await store.init();
  const id = newTaskId();
  const now = new Date().toISOString();
  await store.create(
    { id, owner: 'o', tags: [], prompt: 'p', workspace: 'research', cwd: dir, sessionId: 's', createdAt: now } as never,
    { state: 'running', updatedAt: now, sessionEstablished: false, turns: 0, costUsd: 0, eventCount: 0 } as never,
    { text: 'p', interrupt: false, from: 'o', ts: now },
  );
  for (let seq = 1; seq <= count; seq += 1) {
    await store.appendEvent(id, { seq, ts: now, event: { type: 'assistant', message: { content: [{ type: 'text', text: `e${seq}` }] } } } as never);
  }
  return { store, id };
}

describe('pageEvents tail', () => {
  it('returns next_after so a caller can follow new events after tailing', async () => {
    const { store, id } = await storeWithEvents(10);
    const tail = await pageEvents(store, id, { tail: true, limit: 3 });
    expect(tail.events.map((e) => e.seq)).toEqual([8, 9, 10]);
    expect(tail.next_after).toBe(10);
    expect(tail.total).toBe(10);

    await store.appendEvent(id, { seq: 11, ts: new Date().toISOString(), event: { type: 'result', result: 'done' } } as never);
    const next = await pageEvents(store, id, { after: tail.next_after });
    expect(next.events.map((e) => e.seq)).toEqual([11]);
  });

  it('returns next_after 0 for an empty transcript', async () => {
    const { store, id } = await storeWithEvents(0);
    const tail = await pageEvents(store, id, { tail: true });
    expect(tail.events).toEqual([]);
    expect(tail.next_after).toBe(0);
  });
});

describe('transcript recovery and filtering', () => {
  it('resumes after a torn final record without losing the next event or reusing a cursor', async () => {
    const { store, id } = await storeWithEvents(1);
    await store.appendEvent(id, { seq: 8, ts: 'then', event: { type: 'system', text: '界'.repeat(50000) } });
    await appendFile(join(store.dir(id), 'events.jsonl'), '{"seq":9,"event":');
    const log = await EventLog.open(store, id);
    log.marker('resumed');
    await log.flush();
    const next = await pageEvents(store, id, { after: 8 });
    expect(next.events).toMatchObject([{ seq: 9, subtype: 'resumed' }]);
    expect(next.next_after).toBe(9);
  });

  it('keeps a complete final record missing only its newline', async () => {
    const { store, id } = await storeWithEvents(0);
    await appendFile(join(store.dir(id), 'events.jsonl'), JSON.stringify({ seq: 1, ts: 'then', event: { type: 'system' } }));
    const log = await EventLog.open(store, id);
    log.marker('resumed');
    await log.flush();
    expect((await pageEvents(store, id, {})).events.map((e) => e.seq)).toEqual([1, 2]);
  });

  it('applies raw type filters to the underlying stream events and keeps the next match pageable', async () => {
    const { store, id } = await storeWithEvents(2);
    const opts = { format: 'raw' as const, types: ['assistant'], limit: 1 };
    const first = await pageEvents(store, id, opts);
    expect(first).toMatchObject({ events: [{ seq: 1, event: { type: 'assistant' } }], next_after: 1, has_more: true });
    const next = await pageEvents(store, id, { ...opts, after: first.next_after });
    expect(next).toMatchObject({ events: [{ seq: 2 }], next_after: 2, has_more: false });
  });

  it('tails sparse matches across the transcript and advances past nonmatches', async () => {
    const { store, id } = await storeWithEvents(1);
    await store.appendEvent(id, { seq: 2, ts: 'then', event: { type: 'user', message: { content: [{ type: 'tool_result', content: 'done' }] } } });
    for (let seq = 3; seq <= 12; seq++) await store.appendEvent(id, { seq, ts: 'then', event: { type: 'system' } });
    const tail = await pageEvents(store, id, { tail: true, types: ['tool_result'], limit: 1 });
    expect(tail).toMatchObject({ events: [{ seq: 2, type: 'tool_result' }], total: 12, next_after: 12, has_more: false });
  });
});
