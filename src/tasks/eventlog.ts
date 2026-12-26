import { searchText } from './events.js';
import type { TaskStore } from './store.js';
import type { TaskStatus } from './types.js';

const MAX_EVENT_BYTES = 200_000;

/** Under the status lock, discard exactly the messages counted in the transcript. */
export async function dropPendingMessages(store: TaskStore, id: string, status: TaskStatus, writer?: EventLog): Promise<void> {
  const names = await store.inboxNames(id);
  if (!names.length) return;
  await store.removeInbox(id, names);
  // Without a runner, recover the cursor from disk. A broken log must not block cancellation.
  const log = writer ?? await EventLog.open(store, id).catch(() => undefined);
  if (!log) return;
  log.marker('messages_dropped', { count: names.length });
  await log.flush();
  status.eventCount = log.count;
}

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
