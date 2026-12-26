import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ensureDir, readJson, updateJson, writeJsonAtomic } from '../util/fs.js';
import type { InboxMessage, StoredEvent, TaskMeta, TaskStatus } from './types.js';

export function newTaskId(now = Date.now()): string {
  return `t_${now.toString(36).padStart(9, '0')}${randomBytes(3).toString('hex')}`;
}

const TASK_ID = /^t_[a-z0-9]{10,}$/;

function parseEvent(line: string): StoredEvent | undefined {
  try {
    const record = JSON.parse(line) as StoredEvent;
    if (Number.isSafeInteger(record?.seq) && record.seq > 0 && record.event && typeof record.event === 'object') return record;
  } catch {
    // Readers can see an incomplete append.
  }
  return undefined;
}

export class TaskStore {
  readonly tasksDir: string;

  constructor(readonly dataDir: string) {
    this.tasksDir = join(dataDir, 'tasks');
  }

  dir(id: string): string {
    if (!TASK_ID.test(id)) throw new Error('invalid task id');
    return join(this.tasksDir, id);
  }

  private file(id: string, name: string): string {
    return join(this.dir(id), name);
  }

  async init(): Promise<void> {
    await ensureDir(this.tasksDir);
  }

  async create(meta: TaskMeta, status: TaskStatus, firstMessage: InboxMessage): Promise<void> {
    await ensureDir(join(this.dir(meta.id), 'inbox'));
    await writeJsonAtomic(this.file(meta.id, 'meta.json'), meta);
    await this.pushInbox(meta.id, firstMessage);
    // Publishing status makes the task eligible for recovery by the scheduler.
    await writeJsonAtomic(this.file(meta.id, 'status.json'), status);
  }

  getMeta(id: string): Promise<TaskMeta | undefined> {
    return readJson<TaskMeta>(this.file(id, 'meta.json'));
  }

  getStatus(id: string): Promise<TaskStatus | undefined> {
    return readJson<TaskStatus>(this.file(id, 'status.json'));
  }

  updateMeta<R>(id: string, fn: (meta: TaskMeta) => R): Promise<R> {
    return updateJson<TaskMeta, R>(this.file(id, 'meta.json'), () => { throw new Error('task not found'); }, fn);
  }

  /** Locked update of status.json. fn mutates in place and may return a value. */
  updateStatus<R>(id: string, fn: (status: TaskStatus) => R | Promise<R>): Promise<R> {
    return updateJson<TaskStatus, R>(
      this.file(id, 'status.json'),
      () => { throw new Error('task not found'); },
      async (status) => {
        const result = await fn(status);
        status.updatedAt = new Date().toISOString();
        return result;
      },
    );
  }

  async listIds(): Promise<string[]> {
    try {
      const names = await readdir(this.tasksDir);
      return names.filter((n) => TASK_ID.test(n)).sort().reverse();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  /** Newest-first tasks that have both files readable. */
  async *entries(limit: number): AsyncGenerator<{ meta: TaskMeta; status: TaskStatus }> {
    for (const id of (await this.listIds()).slice(0, limit)) {
      const [meta, status] = await Promise.all([this.getMeta(id), this.getStatus(id)]);
      if (meta && status) yield { meta, status };
    }
  }

  async pushInbox(id: string, message: InboxMessage): Promise<void> {
    const dir = join(this.dir(id), 'inbox');
    await ensureDir(dir);
    const name = `${Date.now().toString().padStart(15, '0')}-${randomBytes(3).toString('hex')}.json`;
    const tmp = join(dir, `.${name}.tmp`);
    await writeFile(tmp, JSON.stringify(message), { mode: 0o600 });
    await rename(tmp, join(dir, name));
  }

  async inboxNames(id: string): Promise<string[]> {
    try {
      return (await readdir(join(this.dir(id), 'inbox'))).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  async readInbox(id: string): Promise<Array<{ name: string; message: InboxMessage }>> {
    const dir = join(this.dir(id), 'inbox');
    const out: Array<{ name: string; message: InboxMessage }> = [];
    for (const name of await this.inboxNames(id)) {
      try {
        out.push({ name, message: JSON.parse(await readFile(join(dir, name), 'utf8')) as InboxMessage });
      } catch {
        /* partially written or already consumed */
      }
    }
    return out;
  }

  async removeInbox(id: string, names: string[]): Promise<void> {
    await Promise.all(names.map((n) => rm(join(this.dir(id), 'inbox', n), { force: true })));
  }

  async appendEvent(id: string, stored: StoredEvent): Promise<void> {
    await appendFile(this.file(id, 'events.jsonl'), JSON.stringify(stored) + '\n', { mode: 0o600 });
  }

  /** Recover the last cursor, including across gaps, before taking over as the sole writer. */
  async resumeEventLog(id: string): Promise<number> {
    const file = await open(this.file(id, 'events.jsonl'), 'a+', 0o600);
    try {
      const { size } = await file.stat();
      let end = size;
      let suffix = Buffer.alloc(0);
      while (end > 0) {
        const start = Math.max(0, end - 64 * 1024);
        const chunk = Buffer.alloc(end - start);
        const { bytesRead } = await file.read(chunk, 0, chunk.length, start);
        if (bytesRead !== chunk.length) throw new Error('short read while recovering transcript');
        const data = Buffer.concat([chunk, suffix]);
        let right = data.length;
        while (right > 0) {
          const newline = data.lastIndexOf(10, right - 1);
          if (newline < 0 && start > 0) break;
          const line = data.subarray(newline + 1, right);
          const record = line.length ? parseEvent(line.toString('utf8')) : undefined;
          if (start + right === size && line.length) {
            // An interrupted append may have lost just the newline, or part of the JSON itself.
            if (record) await file.appendFile('\n');
            else await file.truncate(start + newline + 1);
          }
          if (record) return record.seq;
          right = newline;
        }
        suffix = data.subarray(0, Math.max(0, right));
        end = start;
      }
      return 0;
    } finally {
      await file.close();
    }
  }

  /** Scan once in sequence order. A false return stops the scan and closes the stream. */
  async scanEvents(id: string, visit: (event: StoredEvent) => boolean): Promise<void> {
    const input = createReadStream(this.file(id, 'events.jsonl'));
    try {
      for await (const line of createInterface({ input })) {
        const record = parseEvent(line);
        if (record && !visit(record)) break;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    } finally {
      input.destroy();
    }
  }

  async appendSearchText(id: string, text: string): Promise<void> {
    await appendFile(this.file(id, 'search.txt'), text.replace(/\s+/g, ' ').trim() + '\n', { mode: 0o600 });
  }

  async readSearchText(id: string, maxBytes = 2_000_000): Promise<string> {
    try {
      const buf = await readFile(this.file(id, 'search.txt'));
      return buf.subarray(Math.max(0, buf.length - maxBytes)).toString('utf8');
    } catch {
      return '';
    }
  }

  cancelMarker(id: string): string {
    return this.file(id, 'cancel');
  }

  async setCancelMarker(id: string): Promise<void> {
    await mkdir(this.dir(id), { recursive: true });
    await writeFile(this.cancelMarker(id), new Date().toISOString(), { mode: 0o600 });
  }

  logPath(id: string, name: 'runner.log' | 'stderr.log'): string {
    return this.file(id, name);
  }
}
