import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ensureDir, readJson, updateJson, writeJsonAtomic } from '../util/fs.js';
import type { InboxMessage, StoredEvent, TaskMeta, TaskStatus } from './types.js';

export function newTaskId(now = Date.now()): string {
  return `t_${now.toString(36).padStart(9, '0')}${randomBytes(3).toString('hex')}`;
}

const TASK_ID = /^t_[a-z0-9]{10,}$/;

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
    await writeJsonAtomic(this.file(meta.id, 'status.json'), status);
    await this.pushInbox(meta.id, firstMessage);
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

  async readInbox(id: string): Promise<Array<{ name: string; message: InboxMessage }>> {
    const dir = join(this.dir(id), 'inbox');
    let names: string[];
    try {
      names = (await readdir(dir)).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort();
    } catch {
      return [];
    }
    const out: Array<{ name: string; message: InboxMessage }> = [];
    for (const name of names) {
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

  async countEvents(id: string): Promise<number> {
    let count = 0;
    try {
      for await (const line of createInterface({ input: createReadStream(this.file(id, 'events.jsonl')) })) if (line) count += 1;
    } catch {
      /* no events yet */
    }
    return count;
  }

  /** Reads events with seq > after, up to limit, plus whether more remain. */
  async readEvents(id: string, after: number, limit: number): Promise<{ events: StoredEvent[]; hasMore: boolean }> {
    const events: StoredEvent[] = [];
    let hasMore = false;
    try {
      for await (const line of createInterface({ input: createReadStream(this.file(id, 'events.jsonl')) })) {
        if (!line) continue;
        let parsed: StoredEvent;
        try {
          parsed = JSON.parse(line) as StoredEvent;
        } catch {
          continue;
        }
        if (parsed.seq <= after) continue;
        if (events.length >= limit) {
          hasMore = true;
          break;
        }
        events.push(parsed);
      }
    } catch {
      /* no events yet */
    }
    return { events, hasMore };
  }

  async readTail(id: string, limit: number): Promise<{ events: StoredEvent[]; total: number }> {
    const ring: StoredEvent[] = [];
    let total = 0;
    try {
      for await (const line of createInterface({ input: createReadStream(this.file(id, 'events.jsonl')) })) {
        if (!line) continue;
        try {
          ring.push(JSON.parse(line) as StoredEvent);
        } catch {
          continue;
        }
        total += 1;
        if (ring.length > limit) ring.shift();
      }
    } catch {
      /* no events yet */
    }
    return { events: ring, total };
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
