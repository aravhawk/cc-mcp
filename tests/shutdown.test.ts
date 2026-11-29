import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serverInfoFile } from '../src/service/health.js';
import { startTestServer, waitFor, type TestServer } from './helpers.js';

describe('graceful shutdown', () => {
  let srv: TestServer;
  beforeAll(async () => (srv = await startTestServer()));
  afterAll(async () => srv.cleanup());

  it('records the running version for health checks and removes it on stop', async () => {
    expect(existsSync(serverInfoFile(srv.config))).toBe(true);
  });

  it('lets an in-flight wait finish, refuses new connections afterwards and leaves the task running', async () => {
    const c = await srv.client(await srv.token());
    const { data: started } = await c.call('start_task', { prompt: 'SLEEP:8000 slow' });
    await waitFor(async () => (await c.call('get_task', { task_id: started.id })).data.state === 'running');

    const waiting = c.call('wait_task', { task_id: started.id, timeout_seconds: 2 });
    await new Promise((r) => setTimeout(r, 300));
    const stopping = srv.running.stop();
    const reply = await waiting;
    await stopping;

    expect(reply.data.timed_out).toBe(true);
    await expect(fetch(`${srv.url}/healthz`)).rejects.toThrow();
    expect(existsSync(serverInfoFile(srv.config))).toBe(false);

    await srv.restart();
    const after = await (await srv.client(await srv.token())).call('get_task', { task_id: started.id });
    expect(['running', 'completed']).toContain(after.data.state);
  });
});
