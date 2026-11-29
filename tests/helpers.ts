import { chmodSync, mkdtempSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadConfig, type Config } from '../src/config.js';
import { createLogger } from '../src/log.js';
import { startServer, type Running } from '../src/serve.js';

export const root = fileURLToPath(new URL('..', import.meta.url));
export const fakeClaude = join(root, 'tests/fixtures/fake-claude.mjs');
const runnerEntry = join(root, 'dist/runner-main.js');
chmodSync(fakeClaude, 0o755);

export interface TestServer {
  running: Running;
  config: Config;
  url: string;
  home: string;
  claudeLog: string;
  logs: string[];
  auditLog: () => Array<Record<string, unknown>>;
  claudeCalls: () => Array<{ args: string[]; prompt: string; cwd: string; env: { keys: string[]; oauth: string | null; apiKey: string | null; leaked: string | null } }>;
  token: (label?: string, opts?: { expiresInMs?: number }) => Promise<string>;
  client: (token: string) => Promise<ToolClient>;
  restart: () => Promise<void>;
  cleanup: () => Promise<void>;
}

export interface ToolClient {
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; data: any; text: string }>;
  close: () => Promise<void>;
  raw: Client;
}

export async function startTestServer(
  env: Record<string, string> = {},
  opts: { home?: string; staleHeartbeatMs?: number } = {},
): Promise<TestServer> {
  const existingHome = opts.home;
  const home = existingHome ?? realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-test-')));
  const claudeLog = join(home, 'claude-calls.jsonl');
  const config = loadConfig({
    CC_MCP_HOME: home,
    CC_MCP_PORT: '0',
    CC_MCP_CLAUDE_BIN: fakeClaude,
    CC_MCP_LOG_LEVEL: 'silent',
    CC_MCP_RATE_LIMIT_PER_MINUTE: '100000',
    ...env,
  });
  const saved: Record<string, string | undefined> = {};
  const processEnv: Record<string, string> = {
    FAKE_CLAUDE_LOG: claudeLog,
    SERVER_SECRET: 'must-not-leak',
    CC_MCP_PASS_CHECK: 'x',
  };
  for (const [k, v] of Object.entries(processEnv)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const config2 = { ...config, passEnv: [...config.passEnv, 'FAKE_CLAUDE_LOG'] };
  const logs: string[] = [];
  const log = createLogger('warn', (line) => logs.push(line));

  let running = await startServer(config2, { manager: { runnerEntry, pollMs: 50, staleHeartbeatMs: opts.staleHeartbeatMs }, log });
  const clients: Client[] = [];
  const server: TestServer = {
    running,
    config: config2,
    get url() {
      return `http://127.0.0.1:${running.address.port}`;
    },
    home,
    claudeLog,
    logs,
    auditLog: () => {
      const file = join(config2.dataDir, 'audit.log');
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    },
    claudeCalls: () => (existsSync(claudeLog) ? readFileSync(claudeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    token: async (label = 'test-client', opts = {}) => (await running.authStore.createToken(label, opts)).token,
    client: async (token: string) => {
      const raw = new Client({ name: 'test', version: '0.0.0' });
      await raw.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      clients.push(raw);
      return {
        raw,
        close: () => raw.close(),
        call: async (name, args = {}) => {
          const res = (await raw.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
          const text = res.content[0]?.text ?? '';
          let data: unknown = text;
          try {
            data = JSON.parse(text);
          } catch {
            /* plain text error */
          }
          return { isError: res.isError === true, data, text };
        },
      };
    },
    restart: async () => {
      await running.stop();
      running = await startServer(config2, { manager: { runnerEntry, pollMs: 50, staleHeartbeatMs: opts.staleHeartbeatMs }, log });
      server.running = running;
    },
    cleanup: async () => {
      await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
      await running.stop();
      const tasksDir = join(config2.dataDir, 'tasks');
      for (const id of await readdir(tasksDir).catch(() => [] as string[])) {
        const status = JSON.parse(await readFile(join(tasksDir, id, 'status.json'), 'utf8').catch(() => '{}')) as { runnerPid?: number; claudePid?: number };
        for (const pid of [status.claudePid, status.runnerPid]) {
          if (!pid) continue;
          for (const target of [-pid, pid]) {
            try {
              process.kill(target, 'SIGKILL');
            } catch {
              /* already gone */
            }
          }
        }
      }
      await new Promise((r) => setTimeout(r, 100));
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
  return server;
}

export async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 15_000, intervalMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
