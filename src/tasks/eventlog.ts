import { searchText } from './events.js';
import type { TaskStore } from './store.js';

const MAX_EVENT_BYTES = 200_000;

/** Serialised writer for a task's transcript and its search text. Oversized events are stored as a preview. */
export class EventLog {
  private chain: Promise<void> = Promise.resolve();

  private constructor(
    private readonly store: TaskStore,
    private readonly id: string,
    private seq: number,
  ) {}

  static async open(store: TaskStore, id: string): Promise<EventLog> {
    return new EventLog(store, id, await store.resumeEventLog(id));
  }

  get count(): number {
    return this.seq;
  }

  append(event: Record<string, unknown>, serializedBytes = JSON.stringify(event).length): void {
    const stored = {
      seq: ++this.seq,
      ts: new Date().toISOString(),
      event:
        serializedBytes > MAX_EVENT_BYTES
          ? { type: event.type, truncated: true, bytes: serializedBytes, preview: JSON.stringify(event).slice(0, 2000) }
          : event,
    };
    const text = searchText(event);
    this.chain = this.chain
      .then(() => this.store.appendEvent(this.id, stored))
      .then(() => (text ? this.store.appendSearchText(this.id, text) : undefined))
      .catch(() => undefined);
  }

  marker(subtype: string, fields: Record<string, unknown> = {}): void {
    this.append({ type: 'cc_mcp', subtype, ...fields });
  }

  flush(): Promise<void> {
    return this.chain;
  }
}
