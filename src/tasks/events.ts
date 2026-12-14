import { truncate } from '../util/text.js';
import type { TaskStore } from './store.js';
import type { StoredEvent } from './types.js';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function stringify(value: unknown, max: number): string {
  return truncate(typeof value === 'string' ? value : (JSON.stringify(value) ?? ''), max);
}

function toolResultText(content: unknown, max: number): string {
  if (typeof content === 'string') return truncate(content, max);
  const text = arr(content)
    .map((c) => (isObj(c) && typeof c.text === 'string' ? c.text : isObj(c) ? `[${String(c.type)}]` : String(c)))
    .join('\n');
  return truncate(text, max);
}

/** A compact, LLM-friendly view of one stored stream-json event. */
function compactEvent(stored: StoredEvent, maxChars: number): Json {
  const ev = stored.event;
  const base = { seq: stored.seq, ts: stored.ts };
  const type = typeof ev.type === 'string' ? ev.type : 'other';
  const message = isObj(ev.message) ? ev.message : {};
  const blocks = arr(message.content).filter(isObj);

  if (type === 'assistant') {
    const text = blocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n');
    const calls = blocks
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({ tool: b.name, input: stringify(b.input, Math.min(maxChars, 800)) }));
    return {
      ...base,
      type,
      ...(text ? { text: truncate(text, maxChars) } : {}),
      ...(calls.length ? { tool_calls: calls } : {}),
    };
  }
  if (type === 'user') {
    if (typeof message.content === 'string') return { ...base, type, text: truncate(message.content, maxChars) };
    const results = blocks.filter((b) => b.type === 'tool_result');
    if (results.length) {
      return {
        ...base,
        type: 'tool_result',
        results: results.map((b) => ({ is_error: b.is_error === true, content: toolResultText(b.content, maxChars) })),
      };
    }
    const text = blocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n');
    return { ...base, type, text: truncate(text, maxChars) };
  }
  if (type === 'result') {
    return {
      ...base,
      type,
      subtype: ev.subtype,
      is_error: ev.is_error === true,
      result: typeof ev.result === 'string' ? truncate(ev.result, maxChars) : undefined,
      cost_usd: ev.total_cost_usd,
      num_turns: ev.num_turns,
      duration_ms: ev.duration_ms,
    };
  }
  if (type === 'system') return { ...base, type, subtype: ev.subtype, model: ev.model, session_id: ev.session_id };
  if (type === 'cc_mcp') return { ...base, ...ev, type };
  return { ...base, type: 'other', raw_type: type, data: stringify(ev, maxChars) };
}

/** The plain text of an event, appended to the task's search index. */
export function searchText(ev: Json): string {
  const type = ev.type;
  const message = isObj(ev.message) ? ev.message : {};
  const blocks = arr(message.content).filter(isObj);
  if (type === 'assistant') {
    return blocks
      .map((b) => (b.type === 'text' ? `[assistant] ${String(b.text)}` : b.type === 'tool_use' ? `[tool ${String(b.name)}] ${stringify(b.input, 400)}` : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (type === 'user') {
    if (typeof message.content === 'string') return `[user] ${message.content}`;
    return blocks
      .map((b) => (b.type === 'tool_result' ? `[tool_result] ${toolResultText(b.content, 1500)}` : b.type === 'text' ? `[user] ${String(b.text)}` : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (type === 'result' && typeof ev.result === 'string') return `[result] ${ev.result}`;
  if (type === 'cc_mcp' && typeof ev.message === 'string') return `[user] ${ev.message}`;
  return '';
}

export interface EventPageOptions {
  after?: number;
  limit?: number;
  format?: 'compact' | 'raw';
  types?: string[];
  maxChars?: number;
  tail?: boolean;
}

/** Cursor-paged (or tailed) transcript read. seq is 1-based; after is exclusive. */
export async function pageEvents(store: TaskStore, id: string, opts: EventPageOptions): Promise<{ events: Json[]; next_after?: number; has_more?: boolean; total?: number }> {
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 200);
  const maxChars = Math.min(Math.max(opts.maxChars ?? 2000, 100), 50_000);
  const render = (e: StoredEvent): Json => (opts.format === 'raw' ? { ...e } : compactEvent(e, maxChars));
  const wanted = opts.types?.length ? new Set(opts.types) : undefined;
  const keep = (rendered: Json) => !wanted || wanted.has(String(rendered.type));

  if (opts.tail) {
    const { events, total } = await store.readTail(id, limit * 4);
    // next_after lets a caller that tailed keep following new events with after=<next_after>.
    const last = events[events.length - 1]?.seq ?? Math.max(opts.after ?? 0, 0);
    return { events: events.map(render).filter(keep).slice(-limit), next_after: last, has_more: false, total };
  }

  let cursor = Math.max(opts.after ?? 0, 0);
  const out: Json[] = [];
  for (;;) {
    const batch = await store.readEvents(id, cursor, 200);
    for (const event of batch.events) {
      const rendered = render(event);
      if (keep(rendered)) {
        if (out.length >= limit) return { events: out, next_after: cursor, has_more: true };
        out.push(rendered);
      }
      cursor = event.seq;
    }
    if (!batch.hasMore) return { events: out, next_after: cursor, has_more: false };
  }
}
