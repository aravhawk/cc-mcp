import type { UsageLimit } from './types.js';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Claude Code words it as "You've hit your 5-hour limit", "...weekly limit", "...Opus limit", plus the older "usage limit reached". */
const LIMIT_TEXT = /usage limit|hit your [^.·|\n]{0,40}\blimit\b/i;

const LIMIT_NAMES: Record<string, string> = {
  five_hour: '5-hour limit',
  seven_day: 'weekly limit',
  seven_day_opus: 'Opus weekly limit',
  seven_day_sonnet: 'Sonnet weekly limit',
  seven_day_overage_included: 'Fable limit',
  overage: 'usage credit limit',
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const RESET_TEXT =
  /resets?\s+(?:on\s+)?(?:([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,\s*|\s+at\s+|\s+))?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?(?:\s*\(([^)]+)\))?/i;

export interface StructuredLimit {
  rateLimitType?: string;
  resetsAt?: number;
}

/**
 * The machine-readable form of a limit refusal, preferred over message text because the wording changes.
 * Claude Code sends it as a "rate_limit_event" (status "rejected"), and as api_error "usage_limit_reached" on the assistant
 * message that wraps the refused request.
 */
export function structuredLimit(event: Json): StructuredLimit | undefined {
  const info = event.type === 'rate_limit_event' ? event.rate_limit_info : isObj(event.api_error_params) ? event.api_error_params.rate_limit_info : undefined;
  const refusal = event.type === 'rate_limit_event' ? isObj(info) && info.status === 'rejected' && info.isUsingOverage !== true : event.api_error === 'usage_limit_reached';
  if (!refusal) return undefined;
  const fields = isObj(info) ? info : {};
  return {
    ...(typeof fields.rateLimitType === 'string' ? { rateLimitType: fields.rateLimitType } : {}),
    ...(typeof fields.resetsAt === 'number' && fields.resetsAt > 0 ? { resetsAt: fields.resetsAt } : {}),
  };
}

function zoneOk(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

function wallClock(instant: number, timeZone: string): { year: number; month: number; day: number; offsetMs: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      .formatToParts(new Date(instant))
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>;
  const wall = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return { year: parts.year!, month: parts.month! - 1, day: parts.day!, offsetMs: wall - Math.floor(instant / 1000) * 1000 };
}

/** The instant at which the clocks in timeZone read the given wall time. */
function zonedInstant(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const wall = Date.UTC(year, month, day, hour, minute);
  let instant = wall;
  for (let i = 0; i < 2; i++) instant = wall - wallClock(instant, timeZone).offsetMs;
  return instant;
}

/**
 * Reads "resets 10:20pm (America/Chicago)" (also "resets Dec 3, 10:20pm (...)") into an instant. A time with no date is
 * the next such time after now; a zone Claude Code did not name is the server's own.
 */
export function parseReset(text: string, now = Date.now()): { resetsAt: string; timezone: string } | undefined {
  const m = RESET_TEXT.exec(text);
  if (!m) return undefined;
  const [, monthName, dayText, hourText, minuteText, meridiem, zoneText] = m;
  const timezone = zoneText && zoneOk(zoneText.trim()) ? zoneText.trim() : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const hour = (Number(hourText) % 12) + (meridiem!.toLowerCase() === 'p' ? 12 : 0);
  const minute = Number(minuteText ?? 0);
  if (Number(hourText) < 1 || Number(hourText) > 12 || minute > 59) return undefined;

  const today = wallClock(now, timezone);
  let instant: number;
  if (monthName) {
    const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
    if (month < 0) return undefined;
    instant = zonedInstant(today.year, month, Number(dayText), hour, minute, timezone);
    if (instant < now - 86_400_000) instant = zonedInstant(today.year + 1, month, Number(dayText), hour, minute, timezone);
  } else {
    instant = zonedInstant(today.year, today.month, today.day, hour, minute, timezone);
    if (instant <= now) instant = zonedInstant(today.year, today.month, today.day + 1, hour, minute, timezone);
  }
  return { resetsAt: new Date(instant).toISOString(), timezone };
}

/** Decides whether a failed turn hit a subscription limit and what it knows about the reset; structured fields win over text. */
export function detectUsageLimit(opts: { structured?: StructuredLimit; texts: string[]; now?: number }): { message: string; limit: UsageLimit } | undefined {
  const text = opts.texts.find((t) => LIMIT_TEXT.test(t));
  if (!opts.structured && !text) return undefined;

  const epoch = text ? /\|(\d{10})\b/.exec(text)?.[1] : undefined;
  const parsed = text ? parseReset(text, opts.now) : undefined;
  const limitName = opts.structured?.rateLimitType ? LIMIT_NAMES[opts.structured.rateLimitType] : undefined;
  const instant = opts.structured?.resetsAt ? opts.structured.resetsAt * 1000 : epoch ? Number(epoch) * 1000 : undefined;
  const resetsAt = instant === undefined ? parsed?.resetsAt : new Date(instant).toISOString();

  const named = text ? /hit your ([^.·|\n]{0,40}?\blimit)\b/i.exec(text)?.[1] : undefined;
  const limit: UsageLimit = {
    ...(limitName ?? named ? { limit: limitName ?? named } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(parsed ? { timezone: parsed.timezone } : {}),
  };
  const shown = (text ?? `You've hit your ${limitName ?? 'usage limit'}`).replace(/\|\d{10}\b/, '');
  const message = `${shown}${resetsAt ? ` (resets ${resetsAt})` : ''}. The session is kept: resume it with send_message once the limit resets.`;
  return { message, limit };
}
