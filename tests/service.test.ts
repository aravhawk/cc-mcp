import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { onTestFinished } from 'vitest';
import { UserError } from '../src/errors.js';
import { createBackend, type ExecResult } from '../src/service/backend.js';
import { renderLaunchdPlist, renderSystemdUnit, type UnitSpec } from '../src/service/units.js';

const spec: UnitSpec = { node: '/opt/node 26/bin/node', entry: '/home/pi/cc-mcp/app/current/dist/cli.js', path: '/usr/bin:/home/pi/.npm-global/bin', extraEnv: {} };

function harness(platform: NodeJS.Platform, answers: Record<string, Partial<ExecResult>> = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-svc-')));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const calls: string[] = [];
  const exec = async (cmd: string, args: string[]): Promise<ExecResult> => {
    const key = [cmd, ...args].join(' ');
    calls.push(key);
    return { code: 0, stdout: '', stderr: '', ...answers[key] };
  };
  const streamed: string[] = [];
  const stream = async (cmd: string, args: string[]) => (streamed.push([cmd, ...args].join(' ')), 0);
  return { home, answers, calls, streamed, backend: createBackend({ platform, home, user: 'pi', uid: 1000, exec, stream }) };
}

describe('unit files', () => {
  it('systemd unit restarts on failure, starts at boot and keeps task runners alive across restarts', () => {
    const unit = renderSystemdUnit(spec);
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('WantedBy=default.target');
    expect(unit).toContain('KillMode=process');
    expect(unit).toContain('ExecStart="/opt/node 26/bin/node" "/home/pi/cc-mcp/app/current/dist/cli.js" serve');
    expect(unit).toContain('Environment="CC_MCP_SERVICE=1"');
    expect(unit).toContain('Environment="PATH=/usr/bin:/home/pi/.npm-global/bin"');
  });

  it('escapes what systemd treats specially', () => {
    const unit = renderSystemdUnit({ ...spec, extraEnv: { CC_MCP_HOME: '/data/100%/a "b"' } });
    expect(unit).toContain('Environment="CC_MCP_HOME=/data/100%%/a \\"b\\""');
  });

  it('launchd plist keeps runners alive, restarts on failure and escapes XML', () => {
    const plist = renderLaunchdPlist({ ...spec, extraEnv: { CC_MCP_HOME: '/a&b' } }, '/tmp/cc.log');
    expect(plist).toContain('<key>AbandonProcessGroup</key><true/>');
    expect(plist).toContain('<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>');
    expect(plist).toContain('<key>RunAtLoad</key><true/>');
    expect(plist).toContain('/a&amp;b');
    expect(plist).toContain('<string>serve</string>');
  });
});

describe('service uninstall', () => {
  it.each([
    ['linux', 'systemctl --user disable --now cc-mcp'],
    ['darwin', 'launchctl bootout gui/1000/io.github.aravhawk.cc-mcp'],
  ] as const)('keeps the definition for retry when %s refuses to stop the service', async (platform, command) => {
    const { backend, answers } = harness(platform);
    const { definition } = await backend.install(spec);
    answers[command] = { code: 1, stderr: 'Access denied' };
    await expect(backend.uninstall()).rejects.toThrow(/Access denied/);
    expect(existsSync(definition)).toBe(true);

    // The job may already be unloaded when the operator retries.
    answers[command] = platform === 'darwin' ? { code: 3, stderr: 'No such process' } : { code: 0 };
    await backend.uninstall();
    expect(existsSync(definition)).toBe(false);
  });

  it('reports a failed systemd reload after removing the unit', async () => {
    const { backend, answers } = harness('linux');
    await backend.install(spec);
    answers['systemctl --user daemon-reload'] = { code: 1, stderr: 'Disconnected' };
    await expect(backend.uninstall()).rejects.toThrow(/daemon-reload failed: Disconnected/);
  });

  it('allows a repeat uninstall only when systemd confirms the missing unit is inactive', async () => {
    const state = { stdout: 'LoadState=not-found\nActiveState=active\n' };
    const { backend } = harness('linux', {
      'systemctl --user disable --now cc-mcp': { code: 1, stderr: 'Unit not found' },
      'systemctl --user show cc-mcp --property=LoadState,ActiveState': state,
    });
    await expect(backend.uninstall()).rejects.toThrow(/Unit not found/);
    state.stdout = 'LoadState=not-found\nActiveState=inactive\n';
    await backend.uninstall();
  });
});

describe('systemd backend', () => {
  it('writes the unit, enables and starts it, and turns linger on', async () => {
    const { home, calls, backend } = harness('linux', { 'loginctl show-user pi --property=Linger --value': { stdout: 'no\n' } });
    const result = await backend.install(spec);
    const unitPath = join(home, '.config/systemd/user/cc-mcp.service');
    expect(result.definition).toBe(unitPath);
    expect(readFileSync(unitPath, 'utf8')).toContain('KillMode=process');
    expect(calls).toEqual([
      'systemctl --user show-environment',
      'systemctl --user daemon-reload',
      'systemctl --user enable cc-mcp',
      'systemctl --user restart cc-mcp',
      'loginctl show-user pi --property=Linger --value',
      'loginctl enable-linger pi',
    ]);
    expect(result.notes).toEqual([]);
  });

  it('tells the operator the exact command when linger cannot be enabled', async () => {
    const { backend } = harness('linux', {
      'loginctl show-user pi --property=Linger --value': { stdout: 'no\n' },
      'loginctl enable-linger pi': { code: 1, stderr: 'Access denied' },
    });
    expect((await backend.install(spec)).notes[0]).toContain('sudo loginctl enable-linger pi');
  });

  it('explains a missing user session instead of failing obscurely', async () => {
    const { backend } = harness('linux', { 'systemctl --user show-environment': { code: 1 } });
    await expect(backend.install(spec)).rejects.toThrow(/no systemd user session/);
  });

  it('reports status from systemctl and removes the unit on uninstall', async () => {
    const { home, calls, backend } = harness('linux', {
      'systemctl --user show cc-mcp --property=LoadState,ActiveState,UnitFileState,MainPID': {
        stdout: 'LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nMainPID=4242\n',
      },
      'loginctl show-user pi --property=Linger --value': { stdout: 'yes\n' },
    });
    await backend.install(spec);
    expect(await backend.status()).toEqual({ manager: 'systemd', definition: join(home, '.config/systemd/user/cc-mcp.service'), installed: true, active: true, enabled: true, pid: 4242, linger: true });
    await backend.uninstall();
    expect(existsSync(join(home, '.config/systemd/user/cc-mcp.service'))).toBe(false);
    expect(calls).toContain('systemctl --user disable --now cc-mcp');
  });

  it('streams journald logs for the unit', async () => {
    const { streamed, backend } = harness('linux');
    await backend.logs({ lines: 50, follow: true });
    expect(streamed[0]).toBe('journalctl --user -u cc-mcp -n 50 --no-pager -o short-iso -f');
  });
});

describe('launchd backend', () => {
  it('bootstraps the agent in the user domain and kickstarts it', async () => {
    const { home, calls, backend } = harness('darwin');
    const result = await backend.install(spec);
    const plist = join(home, 'Library/LaunchAgents/io.github.aravhawk.cc-mcp.plist');
    expect(readFileSync(plist, 'utf8')).toContain('AbandonProcessGroup');
    expect(calls).toEqual([
      'launchctl bootout gui/1000/io.github.aravhawk.cc-mcp',
      `launchctl bootstrap gui/1000 ${plist}`,
      'launchctl kickstart -k gui/1000/io.github.aravhawk.cc-mcp',
    ]);
    expect(result.notes[0]).toContain('log in');
  });

  it('retries bootstrap while launchd is still removing the old job', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-svc-')));
    let failures = 2;
    const calls: string[] = [];
    const exec = async (cmd: string, args: string[]): Promise<ExecResult> => {
      calls.push(args[0]!);
      if (args[0] === 'bootstrap' && failures-- > 0) return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const backend = createBackend({ platform: 'darwin', home, user: 'pi', uid: 1000, exec, stream: async () => 0, retryMs: 1 });
    await backend.install(spec);
    expect(calls).toEqual(['bootout', 'bootstrap', 'bootstrap', 'bootstrap', 'kickstart']);
  });

  it('reads running state and pid from launchctl print', async () => {
    const { backend } = harness('darwin', { 'launchctl print gui/1000/io.github.aravhawk.cc-mcp': { stdout: '\tstate = running\n\tpid = 777\n' } });
    await backend.install(spec);
    expect(await backend.status()).toMatchObject({ manager: 'launchd', installed: true, active: true, enabled: true, pid: 777 });
  });
});

it('refuses platforms it cannot manage', () => {
  expect(() => harness('win32')).toThrow(UserError);
});
