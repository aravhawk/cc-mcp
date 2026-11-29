import { execFile, spawn } from 'node:child_process';
import { homedir, userInfo } from 'node:os';
import { createBackend, type Exec, type ServiceBackend } from './backend.js';

/** Never rejects: a missing binary is just a non-zero result the caller can describe. */
export const systemExec: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(cmd, args, { cwd: opts.cwd, timeout: opts.timeoutMs ?? 120_000, maxBuffer: 16_000_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 127) : 0;
      resolve({ code, stdout, stderr: stderr || (err && typeof err.code !== 'number' ? err.message : '') });
    });
  });

const systemStream = (cmd: string, args: string[]): Promise<number> =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'inherit' });
    child.on('error', () => resolve(127));
    child.on('close', (code) => resolve(code ?? 1));
  });

export function systemBackend(): ServiceBackend {
  const user = userInfo();
  return createBackend({ platform: process.platform, home: homedir(), user: user.username, uid: user.uid, exec: systemExec, stream: systemStream });
}
