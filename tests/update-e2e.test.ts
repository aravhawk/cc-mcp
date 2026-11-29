import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AuthStore } from '../src/auth/store.js';
import { loadConfig } from '../src/config.js';
import { isHealthy, serverInfoFile, waitHealthy, type ServerInfo } from '../src/service/health.js';
import type { ServiceBackend } from '../src/service/backend.js';
import { applyUpdate } from '../src/update/apply.js';
import { appPaths, pointCurrent, readState } from '../src/update/install.js';
import type { ReleaseSource } from '../src/update/sources.js';
import { fakeClaude, root, waitFor } from './helpers.js';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-e2e-')));
let server: ChildProcess | undefined;

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

/** A copy of this build, relabelled as another version; "broken" makes it exit at once. */
function release(dir: string, version: string, broken = false): string {
  mkdirSync(dir, { recursive: true });
  cpSync(join(root, 'dist'), join(dir, 'dist'), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pkg, version }));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  if (broken) writeFileSync(join(dir, 'dist', 'cli.js'), 'process.exit(1);\n');
  return dir;
}

afterAll(async () => {
  server?.kill('SIGKILL');
  await rm(home, { recursive: true, force: true });
});

describe('update with a real server process', () => {
  it('swaps versions without touching a running task, and rolls back a release that does not start', async () => {
    const port = await freePort();
    const env = { PATH: process.env.PATH!, HOME: home, CC_MCP_HOME: join(home, 'cc'), CC_MCP_PORT: String(port), CC_MCP_CLAUDE_BIN: fakeClaude, CC_MCP_LOG_LEVEL: 'silent' };
    const config = loadConfig(env);
    const paths = appPaths(config.home);

    const stop = () =>
      new Promise<void>((resolve) => {
        if (!server || server.exitCode !== null) return resolve();
        server.once('exit', () => resolve());
        server.kill('SIGTERM');
      });
    const backend = {
      restart: async () => {
        await stop();
        server = spawn(process.execPath, [join(paths.current, 'dist', 'cli.js'), 'serve'], { env, stdio: 'ignore' });
      },
    } as unknown as ServiceBackend;

    await pointCurrent(paths, release(join(home, 'v1'), '0.1.0'));
    await backend.restart();
    expect(await waitHealthy(config, { timeoutMs: 15_000, version: '0.1.0' })).toBe(true);

    const { token } = await new AuthStore(config.dataDir).createToken('e2e');
    const rpc = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const body = await res.text();
      const payload = body.startsWith('{') ? body : body.split('\n').find((l) => l.startsWith('data:'))!.slice(5);
      return JSON.parse(JSON.parse(payload).result.content[0].text);
    };
    const started = await rpc('start_task', { prompt: 'SLEEP:6000 long job' });
    await waitFor(async () => (await rpc('get_task', { task_id: started.id })).state === 'running');

    const makeSource = (version: string, broken: boolean): ReleaseSource => ({
      latest: async () => version,
      stage: async (_v, stageDir) => release(join(stageDir, 'pkg'), version, broken),
    });
    const deps = (source: ReleaseSource) => ({ paths, source, backend, config, say: () => undefined, audit: { log: () => undefined }, healthTimeoutMs: 6000 });

    expect(await applyUpdate(deps(makeSource('0.2.0', false)), '0.2.0')).toBe('updated');
    expect((await rpc('get_task', { task_id: started.id })).state).toBe('running');
    expect(JSON.parse(readFileSync(serverInfoFile(config), 'utf8')) as ServerInfo).toMatchObject({ version: '0.2.0' });

    const previous = (await readState(paths)).previous;
    expect(await applyUpdate(deps(makeSource('0.3.0', true)), '0.3.0')).toBe('rolled_back');
    expect(await isHealthy(config)).toBe(true);
    expect(JSON.parse(readFileSync(serverInfoFile(config), 'utf8')) as ServerInfo).toMatchObject({ version: '0.2.0' });
    expect((await readState(paths)).failed).toMatchObject({ version: '0.3.0' });
    expect(previous).toBe(join(home, 'v1'));

    const finished = await waitFor(async () => {
      const task = await rpc('wait_task', { task_id: started.id, timeout_seconds: 5 });
      return task.state === 'completed' ? task : false;
    });
    expect(finished.turns).toBe(1);
  });
});
