import { randomBytes } from 'node:crypto';

export function newTaskId(now = Date.now()): string {
  return `t_${now.toString(36).padStart(9, '0')}${randomBytes(3).toString('hex')}`;
}

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Parses 30s / 15m / 12h / 90d into milliseconds. */
export function parseDuration(input: string): number {
  const match = /^(\d+)\s*([smhd])$/.exec(input.trim());
  if (!match) throw new Error(`invalid duration "${input}" (use e.g. 30m, 12h, 90d)`);
  return Number(match[1]) * (UNITS[match[2] as string] as number);
}

export function slugify(input: string, max = 40): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [truncated ${text.length - max} chars]`;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
