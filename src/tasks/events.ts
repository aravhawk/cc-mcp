import { truncate } from '../util/misc.js';
import type { StoredEvent } from './types.js';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export const EVENT_TYPES = ['assistant', 'user', 'tool_result', 'result', 'system', 'cc_mcp', 'other'] as const;

function stringify(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return truncate(text ?? '', max);
}

function toolResultText(content: unknown, max: number): string {
  if (typeof content === 'string') return truncate(content, max);
  const text = arr(content)
    .map((c) => (isObj(c) && typeof c.text === 'string' ? c.text : isObj(c) ? `[${String(c.type)}]` : String(c)))
    .join('\n');
  return truncate(text, max);
}

/** Turns a stored raw stream-json event into a compact, LLM-friendly view. */
export function compactEvent(stored: StoredEvent, maxChars: number): Json {
  const ev = stored.event;
  const base = { seq: stored.seq, ts: stored.ts };
  const type = typeof ev.type === 'string' ? ev.type : 'other';
  const message = isObj(ev.message) ? ev.message : {};
  const blocks = arr(message.content);

  if (type === 'assistant') {
    const text = blocks.filter(isObj).filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n');
    const calls = blocks
      .filter(isObj)
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({ tool: b.name, input: stringify(b.input, Math.min(maxChars, 800)) }));
    const thinking = blocks.filter(isObj).some((b) => b.type === 'thinking');
    return {
      ...base,
      type,
      ...(text ? { text: truncate(text, maxChars) } : {}),
      ...(calls.length ? { tool_calls: calls } : {}),
      ...(thinking && !text && !calls.length ? { note: 'thinking' } : {}),
    };
  }
  if (type === 'user') {
    if (typeof message.content === 'string') return { ...base, type, text: truncate(message.content, maxChars) };
    const results = blocks.filter(isObj).filter((b) => b.type === 'tool_result');
    if (results.length) {
      return {
        ...base,
        type: 'tool_result',
        results: results.map((b) => ({ is_error: b.is_error === true, content: toolResultText(b.content, maxChars) })),
      };
    }
    const text = blocks.filter(isObj).filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n');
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
  if (type === 'system') {
    return { ...base, type, subtype: ev.subtype, model: ev.model, session_id: ev.session_id };
  }
  if (type === 'cc_mcp') return { ...base, ...ev, type };
  return { ...base, type: 'other', raw_type: type, data: stringify(ev, maxChars) };
}

/** Plain text of an event for full-text search. */
export function searchText(ev: Json): string {
  const type = typeof ev.type === 'string' ? ev.type : '';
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
