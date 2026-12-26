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

function compactType(ev: Json): string {
  switch (ev.type) {
    case 'assistant':
    case 'result':
    case 'system':
    case 'cc_mcp':
      return ev.type;
    case 'user':
      return isObj(ev.message) && arr(ev.message.content).some((b) => isObj(b) && b.type === 'tool_result') ? 'tool_result' : 'user';
    default:
      return 'other';
  }
}

/** A compact, LLM-friendly view of one stored stream-json event. */
function compactEvent(stored: StoredEvent, maxChars: number): Json {
  const ev = stored.event;
  const base = { seq: stored.seq, ts: stored.ts };
  const type = compactType(ev);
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
  if (type === 'user' || type === 'tool_result') {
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
  return { ...base, type: 'other', raw_type: typeof ev.type === 'string' ? ev.type : 'other', data: stringify(ev, maxChars) };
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
  let cursor = Math.max(opts.after ?? 0, 0);
  let total = 0;
  let hasMore = false;
  const out: StoredEvent[] = [];
  await store.scanEvents(id, (event) => {
    if (!opts.tail && event.seq <= cursor) return true;
    total += 1;
    if (!wanted || wanted.has(opts.format === 'raw' ? String(event.event.type) : compactType(event.event))) {
      if (out.length === limit) {
        if (!opts.tail) {
          hasMore = true;
          return false;
        }
        out.shift();
      }
      out.push(event);
    }
    cursor = event.seq;
    return true;
  });
  return { events: out.map(render), next_after: cursor, has_more: hasMore, ...(opts.tail ? { total } : {}) };
}
