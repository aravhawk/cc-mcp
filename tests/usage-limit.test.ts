import { expect, it } from 'vitest';
import { parseReset } from '../src/tasks/usage-limit.js';

it.each([
  ['1:30am (Europe/London)', '2026-10-25T00:00Z', '2026-10-25T00:30:00.000Z'],
  ['1:30am (America/Chicago)', '2026-11-01T06:45Z', '2026-11-01T07:30:00.000Z'],
  ['Nov 1, 1:30am (America/Chicago)', '2026-11-01T06:45Z', '2026-11-01T07:30:00.000Z'],
])('uses the next occurrence of a repeated reset time: %s', (text, now, expected) => {
  expect(parseReset(`resets ${text}`, Date.parse(now))?.resetsAt).toBe(expected);
});

it('skips a missing spring-forward time only when the date is unspecified', () => {
  const now = Date.parse('2026-03-08T05:30Z');
  expect(parseReset('resets 2:15am (America/Chicago)', now)?.resetsAt).toBe('2026-03-09T07:15:00.000Z');
  expect(parseReset('resets Mar 8, 2:15am (America/Chicago)', now)).toBeUndefined();
});
