import type { TaskStore } from './store.js';
import type { TaskMeta } from './types.js';
import { taskView, type View } from './view.js';

const SCAN_LIMIT = 500;
const WEIGHT = { label: 5, prompt: 2, result: 2, transcript: 1 };

/** Terms are whitespace-separated words or "quoted phrases"; all of them must appear. */
export function parseQuery(query: string): string[] {
  return [...query.toLowerCase().matchAll(/"([^"]+)"|(\S+)/g)].map((m) => (m[1] ?? m[2]) as string);
}

export interface SearchOptions {
  terms: string[];
  limit: number;
  tag?: string;
  visible: (meta: TaskMeta) => boolean;
}

/**
 * Full-text search by scanning the newest tasks. A personal server has hundreds of tasks, not millions,
 * so plain files plus a weighted occurrence count beat running a search engine on a Pi.
 */
export async function searchTasks(store: TaskStore, opts: SearchOptions): Promise<{ results: View[]; scanned: number }> {
  const hits: Array<{ score: number; view: View; snippets: string[] }> = [];
  let scanned = 0;
  for await (const { meta, status } of store.entries(SCAN_LIMIT)) {
    if (!opts.visible(meta) || (opts.tag && !meta.tags.includes(opts.tag))) continue;
    scanned += 1;
    const fields = [
      { text: `${meta.name ?? ''} ${meta.tags.join(' ')}`, weight: WEIGHT.label },
      { text: meta.prompt, weight: WEIGHT.prompt },
      { text: status.result ?? '', weight: WEIGHT.result },
      { text: await store.readSearchText(meta.id), weight: WEIGHT.transcript },
    ].map((f) => ({ ...f, lower: f.text.toLowerCase() }));

    const everything = fields.map((f) => f.lower).join('\n');
    if (!opts.terms.every((term) => everything.includes(term))) continue;

    let score = 0;
    for (const term of opts.terms) {
      for (const f of fields) score += f.weight * Math.min(f.lower.split(term).length - 1, 10);
    }
    const snippets: string[] = [];
    for (const f of fields) {
      const at = f.lower.indexOf(opts.terms[0] as string);
      if (at >= 0 && snippets.length < 2) snippets.push(f.text.slice(Math.max(0, at - 80), at + 160).replace(/\s+/g, ' ').trim());
    }
    hits.push({ score, view: taskView(meta, status, { brief: true }), snippets });
  }
  hits.sort((a, b) => b.score - a.score || String(b.view.created_at).localeCompare(String(a.view.created_at)));
  return { results: hits.slice(0, opts.limit).map((h) => ({ ...h.view, score: h.score, snippets: h.snippets })), scanned };
}
