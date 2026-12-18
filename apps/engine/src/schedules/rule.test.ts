import { describe, expect, it } from 'vitest';
import { atLocal, checkRule, localDateTime, nextRuns } from './rule.js';

const MONDAY_NOON_UTC = Date.UTC(2026, 11, 21, 12, 0);

describe('times on the Mac’s clock', () => {
  it('turns a local date and time into the moment, in winter and summer', () => {
    expect(atLocal('2026-12-17T12:17', 'Asia/Kolkata')).toBe(Date.UTC(2026, 11, 17, 6, 47));
    expect(atLocal('2026-12-18T09:00', 'America/New_York')).toBe(Date.UTC(2026, 11, 18, 14, 0));
    expect(atLocal('2026-07-01T09:00', 'America/New_York')).toBe(Date.UTC(2026, 6, 1, 13, 0));
  });

  it('reads back what it wrote, and refuses a time with no date', () => {
    const at = Date.UTC(2026, 2, 29, 9, 30);
    expect(atLocal(localDateTime(at, 'Europe/London'), 'Europe/London')).toBe(at);
    expect(localDateTime(at, 'Europe/London')).toBe('2026-03-29T10:30');
    expect(() => atLocal('12:17', 'Asia/Kolkata')).toThrow('not a date and time');
  });
});

describe('schedule rules', () => {
  it('works out runs in the zone the job follows', () => {
    const weekdays = { kind: 'cron', cron: '30 8 * * 1-5' } as const;
    const [kolkata] = nextRuns(weekdays, 'Asia/Kolkata', MONDAY_NOON_UTC, 1);
    const [newYork] = nextRuns(weekdays, 'America/New_York', MONDAY_NOON_UTC, 1);
    // 8:30 Tuesday in Kolkata is 03:00 UTC; 8:30 Monday in New York is 13:30 UTC, still to come.
    expect(new Date(kolkata ?? 0).toISOString()).toBe('2026-12-22T03:00:00.000Z');
    expect(new Date(newYork ?? 0).toISOString()).toBe('2026-12-21T13:30:00.000Z');
  });

  it('runs a one-time job once, and never once it has passed', () => {
    const at = MONDAY_NOON_UTC + 60_000;
    expect(nextRuns({ kind: 'once', at }, 'UTC', MONDAY_NOON_UTC, 3)).toEqual([at]);
    expect(nextRuns({ kind: 'once', at }, 'UTC', at, 3)).toEqual([]);
  });

  it('refuses rules that never run, run too often, or name no real zone', () => {
    const past = { kind: 'once', at: MONDAY_NOON_UTC - 1 } as const;
    expect(() => checkRule(past, 'UTC', MONDAY_NOON_UTC)).toThrow('already passed');
    const often = { kind: 'cron', cron: '*/5 * * * *' } as const;
    expect(() => checkRule(often, 'UTC', MONDAY_NOON_UTC)).toThrow('10 minutes');
    const daily = { kind: 'cron', cron: '0 9 * * *' } as const;
    expect(() => checkRule(daily, 'Mars/Olympus', MONDAY_NOON_UTC)).toThrow('not a time zone');
    expect(() => checkRule({ kind: 'cron', cron: 'every day' }, 'UTC', 0)).toThrow('cron');
    expect(() => checkRule(daily, 'Europe/Paris', MONDAY_NOON_UTC)).not.toThrow();
  });
});
