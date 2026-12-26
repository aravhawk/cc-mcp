import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { expect, it, vi } from 'vitest';
import { installService } from '../src/commands/service.js';
import { loadConfig } from '../src/config.js';
import { createBackend } from '../src/service/backend.js';

it('keeps the same home and env file when the service starts in another directory', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cc-mcp-install-'));
  try {
    vi.stubEnv('CC_MCP_HOME', relative(process.cwd(), home));
    vi.stubEnv('CC_MCP_ENV_FILE', relative(process.cwd(), join(home, 'settings.env')));
    const backend = createBackend({
      platform: 'linux', home, user: 'test', uid: 1000,
      exec: async () => ({ code: 0, stdout: 'yes', stderr: '' }),
      stream: async () => 0,
    });
    const { definition } = await installService(loadConfig(), backend, 0);
    const unit = await readFile(definition, 'utf8');
    expect(unit).toContain(`Environment="CC_MCP_HOME=${home}"`);
    expect(unit).toContain(`Environment="CC_MCP_ENV_FILE=${join(home, 'settings.env')}"`);
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
