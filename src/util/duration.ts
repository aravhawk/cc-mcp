const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Parses 30s, 15m, 12h or 90d into milliseconds. */
export function parseDuration(input: string): number {
  const match = /^(\d+)\s*([smhd])$/.exec(input.trim());
  if (!match) throw new Error(`invalid duration "${input}" (use e.g. 30m, 12h, 90d)`);
  return Number(match[1]) * (UNITS[match[2] as string] as number);
}
