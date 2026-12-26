import type { TaskStore } from './store.js';
import type { TaskMeta } from './types.js';
import { taskView, type View } from './view.js';

const SCAN_LIMIT = 500;
const MATCH_LIMIT = 10;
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

function field(weight: number, ...texts: string[]) {
  return { weight, values: texts.map((text) => ({ text, lower: text.toLowerCase() })) };
}

// Names and tags share a score cap, but a phrase must occur within one value.
function countMatches({ values }: ReturnType<typeof field>, term: string): number {
  let count = 0;
  for (const { lower } of values) {
    let from = 0;
    while (true) {
      const at = lower.indexOf(term, from);
      if (at < 0) break;
      if (++count === MATCH_LIMIT) return count;
      from = at + term.length;
    }
  }
  return count;
}

function scoreTask(fields: ReturnType<typeof field>[], terms: string[]): number {
  let score = 0;
  for (const term of terms) {
    let termScore = 0;
    for (const f of fields) termScore += f.weight * countMatches(f, term);
    if (!termScore) return 0;
    score += termScore;
  }
  return score;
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
      field(WEIGHT.label, meta.name ?? '', ...meta.tags),
      field(WEIGHT.prompt, meta.prompt),
      field(WEIGHT.result, status.result ?? ''),
      field(WEIGHT.transcript, await store.readSearchText(meta.id)),
    ];

    const score = scoreTask(fields, opts.terms);
    if (!score) continue;
    const snippets: string[] = [];
    for (const { values } of fields) {
      for (const { text, lower } of values) {
        const at = lower.indexOf(opts.terms[0]!);
        if (at < 0) continue;
        snippets.push(text.slice(Math.max(0, at - 80), at + 160).replace(/\s+/g, ' ').trim());
        break;
      }
      if (snippets.length === 2) break;
    }
    hits.push({ score, view: taskView(meta, status, { brief: true }), snippets });
  }
  hits.sort((a, b) => b.score - a.score || String(b.view.created_at).localeCompare(String(a.view.created_at)));
  return { results: hits.slice(0, opts.limit).map((h) => ({ ...h.view, score: h.score, snippets: h.snippets })), scanned };
}
