import type { RunPart, ScheduledJob } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import {
  type Calendar,
  describeSchedule,
  formatDuration,
  formatNextRuns,
  formatSent,
  formatWhen,
  jobStatus,
  jobsListed,
  runStatus,
} from '../app/composables/schedules.js';

// Thursday 17 Dec 2026, 10:00 in London.
const now = Date.UTC(2026, 11, 17, 10, 0);
const british: Calendar = { now, locale: 'en-GB', timeZone: 'Europe/London' };
const american: Calendar = { now, locale: 'en-US', timeZone: 'Europe/London' };
const cron = (pattern: string) => ({ kind: 'cron' as const, cron: pattern });

describe('when a message was written', () => {
  it('gives the time alone for today, and the day before that', () => {
    const sent = (day: number) => formatSent(Date.UTC(2026, 11, day, 8, 30), british);
    expect([sent(17), sent(16), sent(14)]).toEqual(['8:30', 'yesterday, 8:30', 'Mon 14 Dec, 8:30']);
  });
});

describe('a schedule in words', () => {
  it('names the days and the time the way the locale writes times', () => {
    expect(describeSchedule(cron('0 9 * * 1'), null, british)).toBe('Every Monday at 9:00');
    expect(describeSchedule(cron('0 9 * * 1'), null, american)).toBe('Every Monday at 9:00 AM');
    expect(describeSchedule(cron('0 9 * * 1'), null, british, 'short')).toBe('Mondays 9:00');
    expect(describeSchedule(cron('30 8 * * 1-5'), null, british)).toBe('Every weekday at 8:30');
    expect(describeSchedule(cron('30 8 * * 1-5'), null, british, 'short')).toBe('Weekdays 8:30');
    expect(describeSchedule(cron('0 2 * * *'), null, british, 'short')).toBe('Daily 2:00');
    expect(describeSchedule(cron('0 9 * * 1,4'), null, british)).toBe(
      'Every Monday and Thursday at 9:00',
    );
    expect(describeSchedule(cron('0 10 1 * *'), null, british, 'short')).toBe('1st of month 10:00');
    expect(describeSchedule(cron('*/30 * * * *'), null, british)).toBe('Every 30 minutes');
  });

  it('names a pinned zone, and shows a pattern it cannot put in words as it is', () => {
    expect(describeSchedule(cron('0 15 * * 1-5'), 'America/New_York', american)).toBe(
      'Every weekday at 3:00 PM New York time',
    );
    expect(describeSchedule(cron('0 9 L * *'), null, british)).toBe('Custom schedule (0 9 L * *)');
  });

  it('says tomorrow for a one-time job due then', () => {
    const at = Date.UTC(2026, 11, 18, 9, 0);
    expect(describeSchedule({ kind: 'once', at }, null, british)).toBe(
      'Tomorrow, Fri 18 Dec at 9:00',
    );
    expect(describeSchedule({ kind: 'once', at }, null, british, 'short')).toBe('Tomorrow 9:00');
  });

  it('names the day of a run and its time', () => {
    expect(formatWhen(Date.UTC(2026, 11, 17, 13), american)).toBe('today, 1:00 PM');
    expect(formatWhen(Date.UTC(2026, 11, 18, 9), american)).toBe('tomorrow, 9:00 AM');
    expect(formatWhen(Date.UTC(2026, 11, 21, 9), british)).toBe('Mon 21 Dec, 9:00');
  });

  it('lists the next runs by time, with each day written once', () => {
    const sameDay = [13, 15, 18].map((hour) => Date.UTC(2026, 11, 17, hour));
    expect(formatNextRuns(sameDay, american)).toBe('today, 1:00 PM, 3:00 PM, 6:00 PM');
    const overnight = [
      Date.UTC(2026, 11, 17, 18),
      Date.UTC(2026, 11, 18, 9),
      Date.UTC(2026, 11, 18, 13),
    ];
    expect(formatNextRuns(overnight, british)).toBe('today, 18:00 · tomorrow, 9:00, 13:00');
    const weekly = [Date.UTC(2026, 11, 21, 9), Date.UTC(2026, 11, 28, 9)];
    expect(formatNextRuns(weekly, british)).toBe('Mon 21 Dec, 9:00 · Mon 28 Dec, 9:00');
    const yearly = [Date.UTC(2026, 11, 17, 12), Date.UTC(2027, 11, 17, 12)];
    expect(formatNextRuns(yearly, british)).toBe('today, 12:00 · Fri, 17 Dec 2027, 12:00');
    expect(formatNextRuns([], british)).toBe('None');
  });

  it('splits days at midnight where the computer is', () => {
    const kolkata: Calendar = { ...british, timeZone: 'Asia/Kolkata' };
    const aroundMidnight = [Date.UTC(2026, 11, 17, 18), Date.UTC(2026, 11, 17, 19)];
    expect(formatNextRuns(aroundMidnight, kolkata)).toBe('today, 23:30 · tomorrow, 0:30');
  });

  it('names the right day tomorrow when the clocks change', () => {
    // Saturday 23:30, before a 23-hour Sunday.
    const spring: Calendar = { ...british, now: Date.UTC(2026, 2, 28, 23, 30) };
    const daily = [Date.UTC(2026, 2, 29, 8), Date.UTC(2026, 2, 30, 8)];
    expect(formatNextRuns(daily, spring)).toBe('tomorrow, 9:00 · Mon 30 Mar, 9:00');
    // Sunday 0:30, with 25 hours in the day.
    const autumn: Calendar = { ...british, now: Date.UTC(2026, 9, 24, 23, 30) };
    expect(formatWhen(Date.UTC(2026, 9, 26, 9), autumn)).toBe('tomorrow, 9:00');
  });

  it('rounds a run time to what a person reads', () => {
    expect(formatDuration(42_000)).toBe('42s');
    expect(formatDuration(4 * 60_000)).toBe('4 min');
    expect(formatDuration(65 * 60_000)).toBe('1 h 5 min');
  });
});

const job = (change: Partial<ScheduledJob>): ScheduledJob => ({
  id: 'job',
  projectId: 'project',
  agentId: 'agent',
  sessionId: 'session',
  createdBy: null,
  name: 'Weekly GitHub summary',
  instruction: 'Summarise',
  rule: cron('0 9 * * 1'),
  timeZone: null,
  ifMissed: 'run',
  status: 'active',
  nextRuns: [],
  lastRun: null,
  connectors: [],
  createdAt: now,
  updatedAt: now,
  ...change,
});
const lastRun = (state: NonNullable<ScheduledJob['lastRun']>['state'], late = false) => ({
  messageId: 'message',
  state,
  late,
  dueAt: now,
  startedAt: now,
  error: null,
});

describe('a list of jobs in a chat', () => {
  it('shows only its project’s, soonest first, for everyone or one agent', () => {
    const jobs = [
      job({ id: 'later', nextRuns: [now + 2] }),
      job({ id: 'sooner', agentId: 'other', nextRuns: [now + 1] }),
      job({ id: 'elsewhere', projectId: 'another' }),
      job({ id: 'gone', status: 'deleted' }),
    ];
    const ids = (agentId: string | null) =>
      jobsListed(jobs, { projectId: 'project', agentId }).map((each) => each.id);
    expect(ids(null)).toEqual(['sooner', 'later']);
    expect(ids('agent')).toEqual(['later']);
  });
});

describe('a job status', () => {
  it('puts what the user did before how the last run went', () => {
    expect(jobStatus(job({ status: 'paused', lastRun: lastRun('failed') }))).toBe('paused');
    expect(jobStatus(job({ lastRun: lastRun('failed') }))).toBe('failed');
    expect(jobStatus(job({ lastRun: lastRun('finished', true) }))).toBe('late');
    expect(jobStatus(job({ lastRun: lastRun('skipped', true) }))).toBe('active');
  });
});

describe('a run status', () => {
  const part: RunPart = {
    type: 'run',
    jobId: 'job',
    name: 'Weekly GitHub summary',
    manual: false,
    dueAt: now,
    startedAt: now,
    finishedAt: null,
    late: false,
    skipped: null,
    attempt: 1,
    attempts: 3,
    retryAt: null,
    error: null,
    nextRunAt: null,
  };

  it('counts tries while retrying and after giving up', () => {
    const retrying = { ...part, retryAt: now + 60_000, error: 'GitHub did not answer.' };
    expect(runStatus(retrying, { status: 'failed' }, undefined, british).label).toBe('Try 2 of 3');
    const failed = { ...part, attempt: 3, error: 'GitHub sign-in expired', finishedAt: now };
    expect(runStatus(failed, { status: 'failed' }, undefined, british).label).toBe(
      'Failed after 3 tries',
    );
  });

  it('says how long a run took, or when a late one ran', () => {
    const done = { ...part, finishedAt: now + 42_000 };
    expect(runStatus(done, { status: 'complete' }, undefined, british).label).toBe(
      'Finished in 42s',
    );
    const late = { ...done, late: true, startedAt: Date.UTC(2026, 11, 17, 7, 48) };
    expect(runStatus(late, { status: 'complete' }, undefined, british).label).toBe(
      'Ran late at 7:48',
    );
  });

  it('shows a run waiting on an approval as waiting on you', () => {
    expect(runStatus(part, { status: 'streaming' }, lastRun('waiting'), british).word).toBe(
      'waiting',
    );
  });
});
