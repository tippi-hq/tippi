import { readlinkSync } from 'node:fs';
import type { ScheduleRule } from '@tippi/protocol';
import { Cron } from 'croner';

/** Repeating jobs may not run more often than this, so a misread rule can't flood a chat. */
export const MIN_INTERVAL_MS = 10 * 60_000;

export class ScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleError';
  }
}

function cronOf(pattern: string, timeZone: string): Cron {
  try {
    return new Cron(pattern, { timezone: timeZone, mode: '5-part' });
  } catch (error) {
    throw new ScheduleError(
      `"${pattern}" is not a five-field cron pattern: ${error instanceof Error ? error.message : 'invalid'}`,
    );
  }
}

/** A date and time as a clock in `zone` shows it, without an offset: "2026-12-18T09:00". */
export const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

/** How far ahead of UTC the clock in `zone` is at `at`, in milliseconds. */
function offsetAt(at: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((each) => each.type === type)?.value);
  const shown = Date.UTC(
    part('year'),
    part('month') - 1,
    part('day'),
    part('hour'),
    part('minute'),
    part('second'),
  );
  return shown - Math.floor(at / 1000) * 1000;
}

/**
 * The moment a clock in `zone` shows `local`. Agents write times as the user says them, on the
 * Mac's clock, so no one has to work out an offset.
 */
export function atLocal(local: string, zone: string): number {
  const wall = LOCAL_DATE_TIME.test(local) ? Date.parse(`${local}Z`) : Number.NaN;
  if (Number.isNaN(wall))
    throw new ScheduleError(`"${local}" is not a date and time like 2026-12-18T09:00.`);
  // The offset at the guess, then at the answer, which differs only across a daylight saving change.
  const guess = wall - offsetAt(wall, zone);
  return wall - offsetAt(guess, zone);
}

/** `at` as a clock in `zone` shows it, in the form atLocal reads. */
export function localDateTime(at: number, zone: string): string {
  return new Date(at + offsetAt(at, zone)).toISOString().slice(0, 16);
}

/** The next `count` run times strictly after `after`, in the zone the job follows. */
export function nextRuns(
  rule: ScheduleRule,
  timeZone: string,
  after: number,
  count: number,
): number[] {
  if (rule.kind === 'once') return rule.at > after ? [rule.at] : [];
  return cronOf(rule.cron, timeZone)
    .nextRuns(count, new Date(after))
    .map((date) => date.getTime());
}

/** Check a rule a model or person wrote: it parses, it runs at least once, and not too often. */
export function checkRule(rule: ScheduleRule, timeZone: string, now: number): void {
  isTimeZone(timeZone);
  const upcoming = nextRuns(rule, timeZone, now, 4);
  if (upcoming.length === 0) {
    throw new ScheduleError(
      rule.kind === 'once' ? 'That time has already passed.' : 'That pattern never runs.',
    );
  }
  for (let index = 1; index < upcoming.length; index++) {
    const gap = (upcoming[index] ?? 0) - (upcoming[index - 1] ?? 0);
    if (gap < MIN_INTERVAL_MS) {
      throw new ScheduleError('A job may run at most once every 10 minutes.');
    }
  }
}

export function isTimeZone(zone: string): string {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone;
  } catch {
    throw new ScheduleError(`"${zone}" is not a time zone. Use an IANA name like Europe/Paris.`);
  }
}

/**
 * The machine's zone as it is now. Node reads it once at start, so after the Mac moves zones the
 * zone is read from /etc/localtime, where macOS and Linux keep it.
 */
export function systemTimeZone(): string {
  const fallback = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let link: string;
  try {
    link = readlinkSync('/etc/localtime');
  } catch {
    // No such link, as in some containers: Node's own idea of the zone is all there is.
    return fallback;
  }
  const zone = /zoneinfo\/(.+)$/.exec(link)?.[1];
  return zone && isValidZone(zone) ? zone : fallback;
}

function isValidZone(zone: string): boolean {
  try {
    isTimeZone(zone);
    return true;
  } catch {
    return false;
  }
}
