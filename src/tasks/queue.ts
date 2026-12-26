import type { Config } from '../config.js';
import { UserError } from '../errors.js';
import { TaskStore } from './store.js';
import { isTerminal } from './types.js';

/** Server-side capacity covers both runner slots and the FIFO waiting list. */
export class QueueStore extends TaskStore {
  private readonly active = new Map<string, { pending: boolean }>();

  constructor(private readonly config: Config) {
    super(config.dataDir);
  }

  // Reuse the scheduler's recovery scan instead of reading the task history twice.
  override async *entries(limit: number) {
    for await (const entry of super.entries(limit)) {
      const { id } = entry.meta;
      if (!isTerminal(entry.status.state) && !this.active.has(id)) this.active.set(id, { pending: false });
      yield entry;
    }
  }

  private async *outstanding() {
    for (const [id, slot] of this.active) {
      if (slot.pending) continue;
      const status = await this.getStatus(id);
      // A resume can replace an old admission while its status is being read.
      if (this.active.get(id) !== slot) continue;
      if (!status || isTerminal(status.state)) this.active.delete(id);
      else yield { id, status };
    }
  }

  /** Reserve before asynchronous setup. A slow launch still occupies just one slot. */
  private async reserve(id: string) {
    const capacity = this.config.maxConcurrent + this.config.maxQueue;
    if (!this.active.has(id) && this.active.size >= capacity) {
      for await (const _ of this.outstanding()) {
        if (this.active.size < capacity) break;
      }
      if (this.active.size >= capacity) throw new UserError('the task queue is full; try again later');
    }
    const slot = { pending: true };
    this.active.set(id, slot);
    return slot;
  }

  async withAdmission<T>(id: string, prepare: (reserve: () => Promise<void>) => Promise<T>): Promise<T> {
    let slot: { pending: boolean } | undefined;
    try {
      const result = await prepare(async () => { slot = await this.reserve(id); });
      if (slot) {
        // Break equal timestamp ties in enqueue order, even if setup finished out of order.
        this.active.delete(id);
        this.active.set(id, { pending: false });
      }
      return result;
    } catch (err) {
      if (slot && this.active.get(id) === slot) this.active.delete(id);
      throw err;
    }
  }

  async queuePosition(id: string, queuedAt: string): Promise<number> {
    let free = this.config.maxConcurrent;
    let ahead = 0;
    let before = true;
    for await (const task of this.outstanding()) {
      if (task.id === id) before = false;
      else if (task.status.state === 'running') free -= 1;
      else if (task.status.queuedAt < queuedAt || (before && task.status.queuedAt === queuedAt)) ahead += 1;
    }
    // The oldest queued tasks already have a runner slot while "running" is being published.
    return Math.max(1, ahead + 1 - Math.max(0, free));
  }
}
