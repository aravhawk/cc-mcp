import { mkdir, rm, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { UserError } from '../errors.js';
import { sleep } from '../util/fs.js';
import { LAUNCHD_LABEL, renderLaunchdPlist, renderSystemdUnit, SERVICE_NAME, type UnitSpec } from './units.js';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Exec = (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<ExecResult>;

export interface ServiceStatus {
  manager: 'systemd' | 'launchd';
  definition: string;
  installed: boolean;
  active: boolean;
  enabled: boolean;
  pid?: number;
  /** systemd only: without linger the user service stops at logout and does not start at boot. */
  linger?: boolean;
}

interface InstallResult {
  definition: string;
  notes: string[];
}

export interface ServiceBackend {
  readonly manager: 'systemd' | 'launchd';
  install(spec: UnitSpec): Promise<InstallResult>;
  uninstall(): Promise<void>;
  status(): Promise<ServiceStatus>;
  restart(): Promise<void>;
  /** Runs the platform's log viewer on the terminal and resolves with its exit code. */
  logs(opts: { lines: number; follow: boolean }): Promise<number>;
}

export interface BackendDeps {
  platform: NodeJS.Platform;
  home: string;
  user: string;
  uid: number;
  exec: Exec;
  stream: (cmd: string, args: string[]) => Promise<number>;
  /** Base delay between launchctl bootstrap attempts. */
  retryMs?: number;
}

const exists = (path: string) => access(path).then(() => true, () => false);

function must(result: ExecResult, what: string): void {
  if (result.code !== 0) throw new UserError(`${what} failed: ${(result.stderr || result.stdout).trim() || `exit code ${result.code}`}`);
}

function systemdBackend({ home, user, exec, stream }: BackendDeps): ServiceBackend {
  const unitPath = join(home, '.config', 'systemd', 'user', `${SERVICE_NAME}.service`);
  const ctl = (...args: string[]) => exec('systemctl', ['--user', ...args]);

  const lingering = async (): Promise<boolean> => {
    const result = await exec('loginctl', ['show-user', user, '--property=Linger', '--value']);
    return result.code === 0 && result.stdout.trim() === 'yes';
  };

  return {
    manager: 'systemd',
    async install(spec) {
      const session = await ctl('show-environment');
      if (session.code !== 0) {
        throw new UserError('no systemd user session here. Log in directly (ssh or console, not su or sudo) or run: loginctl enable-linger ' + user);
      }
      await mkdir(dirname(unitPath), { recursive: true });
      await writeFile(unitPath, renderSystemdUnit(spec));
      must(await ctl('daemon-reload'), 'systemctl daemon-reload');
      must(await ctl('enable', SERVICE_NAME), 'systemctl enable');
      must(await ctl('restart', SERVICE_NAME), 'systemctl restart');

      const notes: string[] = [];
      if (!(await lingering())) {
        const enabled = await exec('loginctl', ['enable-linger', user]);
        if (enabled.code !== 0) notes.push(`To start at boot without logging in, run once: sudo loginctl enable-linger ${user}`);
      }
      return { definition: unitPath, notes };
    },

    async uninstall() {
      const disabled = await ctl('disable', '--now', SERVICE_NAME);
      if (disabled.code !== 0 && !(await exists(unitPath))) {
        // A repeat uninstall can fail on a missing unit, but deleting a unit file alone doesn't stop a service.
        const shown = await ctl('show', SERVICE_NAME, '--property=LoadState,ActiveState');
        if (shown.code === 0 && /^LoadState=not-found$/m.test(shown.stdout) && /^ActiveState=inactive$/m.test(shown.stdout)) return;
      }
      must(disabled, 'systemctl disable --now');
      await rm(unitPath, { force: true });
      must(await ctl('daemon-reload'), 'systemctl daemon-reload');
    },

    async status() {
      const shown = await ctl('show', SERVICE_NAME, '--property=LoadState,ActiveState,UnitFileState,MainPID');
      const props = Object.fromEntries(shown.stdout.split('\n').map((line) => line.split(/=(.*)/s).slice(0, 2) as [string, string]));
      const pid = Number(props.MainPID);
      return {
        manager: 'systemd',
        definition: unitPath,
        installed: props.LoadState === 'loaded' && (await exists(unitPath)),
        active: props.ActiveState === 'active',
        enabled: props.UnitFileState === 'enabled',
        pid: pid > 0 ? pid : undefined,
        linger: await lingering(),
      };
    },

    async restart() {
      must(await ctl('restart', SERVICE_NAME), 'systemctl restart');
    },

    logs: ({ lines, follow }) => stream('journalctl', ['--user', '-u', SERVICE_NAME, '-n', String(lines), '--no-pager', '-o', 'short-iso', ...(follow ? ['-f'] : [])]),
  };
}

function launchdBackend({ home, uid, exec, stream, retryMs = 500 }: BackendDeps): ServiceBackend {
  const plist = join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  const logFile = join(home, 'Library', 'Logs', 'cc-mcp', 'cc-mcp.log');
  const domain = `gui/${uid}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;

  return {
    manager: 'launchd',
    async install(spec) {
      await mkdir(dirname(plist), { recursive: true });
      await mkdir(dirname(logFile), { recursive: true });
      await writeFile(plist, renderLaunchdPlist(spec, logFile));
      await exec('launchctl', ['bootout', target]);
      // bootout returns before the old job is gone, and bootstrap fails with "Input/output error" until it is.
      let bootstrapped = await exec('launchctl', ['bootstrap', domain, plist]);
      for (let attempt = 1; bootstrapped.code !== 0 && attempt < 5; attempt += 1) {
        await sleep(retryMs * attempt);
        bootstrapped = await exec('launchctl', ['bootstrap', domain, plist]);
      }
      must(bootstrapped, 'launchctl bootstrap');
      must(await exec('launchctl', ['kickstart', '-k', target]), 'launchctl kickstart');
      return { definition: plist, notes: ['launchd starts user agents when you log in. For a Mac that boots unattended, enable automatic login.'] };
    },

    async uninstall() {
      const stopped = await exec('launchctl', ['bootout', target]);
      // An already unloaded job can report "No such process" (3) or "Could not find service" (113).
      if (stopped.code !== 3 && stopped.code !== 113) must(stopped, 'launchctl bootout');
      await rm(plist, { force: true });
    },

    async status() {
      const printed = await exec('launchctl', ['print', target]);
      const loaded = printed.code === 0;
      const pid = Number(/\bpid = (\d+)/.exec(printed.stdout)?.[1]);
      return {
        manager: 'launchd',
        definition: plist,
        installed: await exists(plist),
        active: loaded && /\bstate = running\b/.test(printed.stdout),
        enabled: loaded,
        pid: pid > 0 ? pid : undefined,
      };
    },

    async restart() {
      must(await exec('launchctl', ['kickstart', '-k', target]), 'launchctl kickstart');
    },

    logs: ({ lines, follow }) => stream('tail', ['-n', String(lines), ...(follow ? ['-F'] : []), logFile]),
  };
}

export function createBackend(deps: BackendDeps): ServiceBackend {
  if (deps.platform === 'linux') return systemdBackend(deps);
  if (deps.platform === 'darwin') return launchdBackend(deps);
  throw new UserError(`cc-mcp service supports Linux (systemd) and macOS (launchd), not ${deps.platform}`);
}
