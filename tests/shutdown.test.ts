import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/serve.js';
import { TaskManager } from '../src/tasks/manager.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serverInfoFile } from '../src/service/health.js';
import { startTestServer, waitFor, type TestServer } from './helpers.js';

it('releases the listener and manager if startup cannot publish server metadata', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cc-mcp-start-'));
  const config = loadConfig({ CC_MCP_HOME: home, CC_MCP_PORT: '0', CC_MCP_LOG_LEVEL: 'silent' });
  const listen = vi.spyOn(Server.prototype, 'listen');
  const start = vi.spyOn(TaskManager.prototype, 'start');
  const stop = vi.spyOn(TaskManager.prototype, 'stop');
  try {
    await mkdir(serverInfoFile(config), { recursive: true });
    await expect(startServer(config)).rejects.toMatchObject({ code: 'EISDIR' });
    expect((listen.mock.instances[0] as Server).listening).toBe(false);
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    for (const server of listen.mock.instances as Server[]) if (server.listening) server.close();
    for (const manager of start.mock.instances as TaskManager[]) if (!stop.mock.instances.includes(manager)) manager.stop();
    listen.mockRestore();
    start.mockRestore();
    stop.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
});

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
