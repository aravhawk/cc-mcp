import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

/** Signals a process group (children started with detached: true lead their own), falling back to the pid. */
export function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/**
 * True when pid is alive and its command line contains marker (a task id or session id). Recorded pids outlive their
 * processes, most obviously across a reboot, and the number may since belong to anything this user runs.
 */
export function processMatches(pid: number | undefined, marker: string | undefined): boolean {
  if (!pid || !marker) return false;
  if (existsSync('/proc/self/cmdline')) {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(marker);
    } catch {
      return false;
    }
  }
  try {
    return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 }).includes(marker);
  } catch {
    return false;
  }
}
