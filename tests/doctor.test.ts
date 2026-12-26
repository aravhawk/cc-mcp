import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { fakeClaude, root } from './helpers.js';

it('doctor reports both broken state files without losing other checks or printing file contents', () => {
  const home = mkdtempSync(join(tmpdir(), 'cc-mcp-doctor-'));
  try {
    for (const [dir, file] of [['data/state', 'auth.json'], ['app', 'state.json']] as const) {
      mkdirSync(join(home, dir), { recursive: true });
      writeFileSync(join(home, dir, file), 'bad-state');
    }
    const result = spawnSync(process.execPath, [join(root, 'dist/cli.js'), 'doctor', '--json'], {
      env: { PATH: process.env.PATH, HOME: home, CC_MCP_HOME: home, CC_MCP_CLAUDE_BIN: fakeClaude },
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    const checks = JSON.parse(result.stdout);
    expect(checks).toContainEqual({ name: 'bearer tokens', status: 'fail', detail: expect.stringContaining('auth.json') });
    expect(checks).toContainEqual({ name: 'auto-update', status: 'fail', detail: expect.stringContaining('state.json') });
    expect(checks).toContainEqual(expect.objectContaining({ name: 'service' }));
    expect(result.stdout + result.stderr).not.toContain('bad-state');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
