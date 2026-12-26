import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { onTestFinished } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/log.js';
import { TaskManager } from '../src/tasks/manager.js';
import { QueueStore } from '../src/tasks/queue.js';

const owner = { tokenId: 'test', label: 'test', kind: 'bearer' } as const;

async function setup(maxQueue = 2, home?: string) {
  const dir = home ?? await mkdtemp(join(tmpdir(), 'cc-mcp-queue-'));
  const config = loadConfig({ CC_MCP_HOME: dir, CC_MCP_MAX_CONCURRENT: '1', CC_MCP_MAX_QUEUE: String(maxQueue) });
  const store = new QueueStore(config);
  const manager = new TaskManager(config, store, { log() {} }, createLogger('silent'));
  // Hold the launch before it publishes "running", without spawning a real child.
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const launch = vi.spyOn(store, 'updateStatus').mockImplementationOnce(() => pending);
  onTestFinished(async () => {
    manager.stop();
    release();
    launch.mockRestore();
    if (!home) await rm(dir, { recursive: true, force: true });
  });
  await manager.start();
  return { manager, store, launch, dir, start: (prompt: string) => manager.create(owner, { prompt }) };
}

it('reserves the first runner slot while its running status is still being written', async () => {
  const { manager, launch, start } = await setup();
  await start('first');
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  const second = await start('second');
  expect(launch).toHaveBeenCalledOnce();
  expect(await manager.get(owner, String(second.id))).toMatchObject({ state: 'queued', queue_position: 1 });
  const third = await start('third');
  expect(await manager.get(owner, String(third.id))).toMatchObject({ state: 'queued', queue_position: 2 });
  await expect(start('fourth')).rejects.toThrow('queue is full');
});

it('admits only one runner and two waiters across simultaneous starts', async () => {
  const { start, launch } = await setup();
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => start(String(i))));
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
  for (const result of results) {
    if (result.status === 'rejected') expect(result.reason.message).toContain('queue is full');
  }
});

it('releases failed reservations and recovers occupied slots on restart with no waiting room', async () => {
  const { manager, start, dir, launch } = await setup(0);
  await expect(manager.create(owner, { prompt: 'bad', isolation: 'worktree' })).rejects.toThrow('requires path');
  await start('first');
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  manager.stop();
  const restarted = await setup(0, dir);
  await vi.waitFor(() => expect(restarted.launch).toHaveBeenCalledOnce());
  await expect(restarted.start('overflow')).rejects.toThrow('queue is full');
});

it('counts resumed tasks and releases the waiting slot on cancellation', async () => {
  const { manager, launch, start } = await setup(1);
  await start('first');
  const id = String((await start('second')).id);
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  await manager.cancel(owner, id);
  expect(await manager.sendMessage(owner, id, 'resume')).toMatchObject({ action: 'resumed', queue_position: 1 });
  await expect(start('overflow')).rejects.toThrow('queue is full');
  await manager.cancel(owner, id);
  await start('new waiter');
  await expect(manager.sendMessage(owner, id, 'overflow')).rejects.toThrow('queue is full');
});

it('does not replay pending instructions after cancelling a missing runner', async () => {
  const { manager, store, start, launch } = await setup();
  const id = String((await start('obsolete')).id);
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  await store.updateStatus(id, (s) => { s.state = 'running'; });
  await manager.sendMessage(owner, id, 'also obsolete', 'join');
  expect(await manager.cancel(owner, id)).toMatchObject({ state: 'cancelled' });
  await manager.sendMessage(owner, id, 'fresh', 'resume');
  expect((await store.readInbox(id)).map((m) => m.message.text)).toEqual(['fresh']);
  expect(await manager.events(owner, id, {})).toMatchObject({ events: [{ subtype: 'messages_dropped', count: 2 }] });
});

it('can resume a previously failed task even if the old inbox was full', async () => {
  const { manager, store, start, launch } = await setup();
  const id = String((await start('obsolete')).id);
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  for (let i = 1; i < 20; i++) await store.pushInbox(id, { text: String(i), from: owner.label, ts: 'then', interrupt: false });
  await expect(manager.sendMessage(owner, id, 'overflow')).rejects.toThrow('too many pending messages');
  await store.updateStatus(id, (s) => { s.state = 'failed'; });
  expect(await manager.sendMessage(owner, id, 'fresh')).toMatchObject({ action: 'resumed' });
  expect((await store.readInbox(id)).map((m) => m.message.text)).toEqual(['fresh']);
  expect(await manager.events(owner, id, {})).toMatchObject({ events: [{ subtype: 'messages_dropped', count: 20 }] });
});
