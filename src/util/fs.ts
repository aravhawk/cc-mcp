import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function ensureDir(dir: string, mode = 0o700): Promise<void> {
  await mkdir(dir, { recursive: true, mode });
}

export async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export async function writeJsonAtomic(file: string, data: unknown, mode = 0o600): Promise<void> {
  await ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** A lock is stale when its holder process is gone, or when it is simply too old. */
async function lockIsStale(lock: string, staleMs: number): Promise<boolean> {
  try {
    const info = await stat(lock);
    const holder = Number(await readFile(join(lock, 'pid'), 'utf8').catch(() => ''));
    if (holder > 0 && holder !== process.pid) {
      try {
        process.kill(holder, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true;
      }
    }
    return Date.now() - info.mtimeMs > (holder > 0 ? staleMs : Math.min(staleMs, 2000));
  } catch {
    // The holder released between our mkdir attempt and this check. Removing now could delete the next owner's lock.
    return false;
  }
}

export interface LockOptions {
  timeoutMs?: number;
  staleMs?: number;
}

/** Cross-process mutex built on atomic mkdir, so the CLI and the server can safely share state files. */
export async function withLock<T>(file: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const { timeoutMs = 10_000, staleMs = 5_000 } = opts;
  const lock = `${file}.lock`;
  const started = Date.now();
  await ensureDir(dirname(file));
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
      await writeFile(join(lock, 'pid'), String(process.pid)).catch(() => undefined);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (await lockIsStale(lock, staleMs)) {
        await rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for lock ${lock}`, { cause: err });
      await sleep(10 + Math.random() * 30);
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Locked read-modify-write of a JSON file. */
export async function updateJson<T, R = T>(
  file: string,
  init: () => T,
  fn: (current: T) => R | Promise<R>,
): Promise<R> {
  return withLock(file, async () => {
    const current = (await readJson<T>(file)) ?? init();
    const result = await fn(current);
    await writeJsonAtomic(file, current);
    return result;
  });
}
