import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
