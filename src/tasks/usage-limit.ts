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

function resetZone(name?: string): { timezone: string; zoneId: string } {
  const timezone = name?.trim();
  if (timezone) {
    try {
      // Intl also recognizes abbreviations like CST. Temporal needs the corresponding zone ID.
      return { timezone, zoneId: new Intl.DateTimeFormat('en-US', { timeZone: timezone }).resolvedOptions().timeZone };
    } catch {
      // Fall back to the server zone for unknown names.
    }
  }
  const zoneId = Temporal.Now.timeZoneId();
  return { timezone: zoneId, zoneId };
}

/**
 * Reads "resets 10:20pm (America/Chicago)" (also "resets Dec 3, 10:20pm (...)") into an instant. A time with no date is
 * the next such time after now; a zone Claude Code did not name is the server's own.
 */
export function parseReset(text: string, now = Date.now()): { resetsAt: string; timezone: string } | undefined {
  const m = RESET_TEXT.exec(text);
  if (!m) return undefined;
  const [, monthName, dayText, hourText, minuteText, meridiem, zoneText] = m;
  const { timezone, zoneId } = resetZone(zoneText);
  const hour = (Number(hourText) % 12) + (meridiem!.toLowerCase() === 'p' ? 12 : 0);
  const minute = Number(minuteText ?? 0);
  if (Number(hourText) < 1 || Number(hourText) > 12 || minute > 59) return undefined;

  const today = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zoneId).toPlainDate();
  const month = monthName ? MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) + 1 : undefined;
  if (month === 0) return undefined;

  // A dated reset can roll into next year. An undated one can skip tomorrow's spring-forward gap.
  for (let i = 0; i < (month ? 2 : 3); i++) {
    const date = month ? today.with({ year: today.year + i, month, day: Number(dayText) }) : today.add({ days: i });
    const wall = date.toPlainDateTime({ hour, minute });
    let reset = wall.toZonedDateTime(zoneId);
    // During fall-back the same wall time can still be ahead of us on the second clock.
    if (reset.epochMilliseconds <= now) reset = wall.toZonedDateTime(zoneId, { disambiguation: 'later' });
    if (month ? reset.epochMilliseconds < now - 86_400_000 : reset.epochMilliseconds <= now) continue;

    // Never report a different date or time when the requested one doesn't exist.
    if (month && date.day !== Number(dayText)) return undefined;
    if (reset.toPlainDateTime().equals(wall)) return { resetsAt: reset.toInstant().toString({ fractionalSecondDigits: 3 }), timezone };
    if (month) return undefined;
  }
  return undefined;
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
