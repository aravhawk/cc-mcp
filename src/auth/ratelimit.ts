export interface LimitResult {
  allowed: boolean;
  retryAfterSec: number;
}

/** In-memory sliding-window limiter. Bounded so a flood of distinct keys cannot exhaust memory. */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    readonly limit: number,
    readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  hit(key: string, now = Date.now()): LimitResult {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(((recent[0] as number) + this.windowMs - now) / 1000)) };
    }
    recent.push(now);
    this.hits.delete(key);
    this.hits.set(key, recent);
    if (this.hits.size > this.maxKeys) this.evict(cutoff);
    return { allowed: true, retryAfterSec: 0 };
  }

  private evict(cutoff: number): void {
    for (const [key, times] of this.hits) {
      if (times.every((t) => t <= cutoff)) this.hits.delete(key);
    }
    while (this.hits.size > this.maxKeys) {
      const oldest = this.hits.keys().next().value as string;
      this.hits.delete(oldest);
    }
  }
}

export interface LockoutOptions {
  maxFailures: number;
  baseMs: number;
  maxMs: number;
  windowMs?: number;
}

interface LockoutEntry {
  failures: number;
  level: number;
  lockedUntil: number;
  lastFailure: number;
}

/** Per-key auth-failure tracker that locks a key out for exponentially growing periods. */
export class LockoutTracker {
  private readonly entries = new Map<string, LockoutEntry>();
  private readonly windowMs: number;

  constructor(
    private readonly opts: LockoutOptions,
    private readonly maxKeys = 10_000,
  ) {
    this.windowMs = opts.windowMs ?? 10 * 60_000;
  }

  check(key: string, now = Date.now()): LimitResult {
    const entry = this.entries.get(key);
    if (!entry || entry.lockedUntil <= now) return { allowed: true, retryAfterSec: 0 };
    return { allowed: false, retryAfterSec: Math.ceil((entry.lockedUntil - now) / 1000) };
  }

  /** Records a failure. Returns true when this failure triggered a (new) lockout. */
  fail(key: string, now = Date.now()): boolean {
    let entry = this.entries.get(key);
    const decayMs = Math.max(this.opts.maxMs * 2, this.windowMs);
    if (!entry || now - entry.lastFailure > decayMs) {
      entry = { failures: 0, level: 0, lockedUntil: 0, lastFailure: now };
    } else if (now - entry.lastFailure > this.windowMs) {
      entry.failures = 0;
    }
    entry.failures += 1;
    entry.lastFailure = now;
    let locked = false;
    if (entry.failures >= this.opts.maxFailures) {
      const duration = Math.min(this.opts.maxMs, this.opts.baseMs * 2 ** entry.level);
      entry.level += 1;
      entry.failures = 0;
      entry.lockedUntil = now + duration;
      locked = true;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > this.maxKeys) this.entries.delete(this.entries.keys().next().value as string);
    return locked;
  }

  success(key: string, now = Date.now()): void {
    const entry = this.entries.get(key);
    if (entry && entry.lockedUntil <= now) this.entries.delete(key);
  }
}
