import type { Message, RunPart, ScheduledJob, ScheduleRule } from '@tippi/protocol';

/** Where dates are shown: the Mac's locale and zone unless a test pins them. */
export interface Calendar {
  now: number;
  locale?: string;
  timeZone?: string;
}

const DAY = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function format(at: number, calendar: Calendar, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(calendar.locale, {
    timeZone: calendar.timeZone,
    ...options,
  }).format(at);
}

/** "9:00" or "9:00 AM", as the locale writes it. */
export const formatTime = (at: number, calendar: Calendar) =>
  format(at, calendar, { hour: 'numeric', minute: '2-digit' });

/** Next January is plain from December; a date a year out needs its year to tell it apart. */
const otherYear = (at: number, calendar: Calendar) => Math.abs(at - calendar.now) > 183 * DAY;

/** "Mon 21 Dec", in the locale's order, with the year when it is far off. */
const formatDay = (at: number, calendar: Calendar) =>
  format(at, calendar, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(otherYear(at, calendar) && { year: 'numeric' }),
  });

/** The date a moment falls on, as a day count: a day is not always 24 hours long. */
const dayNumber = (at: number, calendar: Calendar) =>
  // Swedish writes dates as ISO does, which is read back as UTC.
  Date.parse(
    format(
      at,
      { ...calendar, locale: 'sv-SE' },
      { year: 'numeric', month: '2-digit', day: '2-digit' },
    ),
  ) / DAY;

/** "today", "tomorrow" or "yesterday" when the moment falls on one of them. */
export function relativeDay(at: number, calendar: Calendar): string | undefined {
  const away = dayNumber(at, calendar) - dayNumber(calendar.now, calendar);
  if (away === 0) return 'today';
  if (away === 1) return 'tomorrow';
  if (away === -1) return 'yesterday';
}

/** "today, 8:30" or "Mon 14 Dec, 9:00". */
export function formatWhen(at: number, calendar: Calendar): string {
  return `${relativeDay(at, calendar) ?? formatDay(at, calendar)}, ${formatTime(at, calendar)}`;
}

/** When a message was written: "8:30" today, else "yesterday, 8:30" or "Mon 14 Dec, 9:00". */
export const formatSent = (at: number, calendar: Calendar) =>
  relativeDay(at, calendar) === 'today' ? formatTime(at, calendar) : formatWhen(at, calendar);

/** "today, 13:00, 18:00 · tomorrow, 9:00": each day once, with its times. */
export function formatNextRuns(runs: number[], calendar: Calendar): string {
  const days = new Map<string, string[]>();
  for (const at of runs) {
    const day = relativeDay(at, calendar) ?? formatDay(at, calendar);
    days.set(day, [...(days.get(day) ?? []), formatTime(at, calendar)]);
  }
  return [...days].map(([day, times]) => [day, ...times].join(', ')).join(' · ') || 'None';
}

/** "42s", "4 min" or "1 h 5 min". */
export function formatDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)} h ${rest} min` : `${minutes / 60} h`;
}

/** "New York" for America/New_York. */
export const zoneName = (zone: string) => (zone.split('/').pop() ?? zone).replaceAll('_', ' ');

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function ordinal(day: number): string {
  if (day % 100 >= 11 && day % 100 <= 13) return `${day}th`;
  return `${day}${{ 1: 'st', 2: 'nd', 3: 'rd' }[day % 10] ?? 'th'}`;
}

function listWords(words: string[]): string {
  if (words.length < 2) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

const NUMBER = /^\d+$/;

/** "a-b,c" as each number it names, or undefined for steps and other syntax. */
function numbers(field: string): number[] | undefined {
  const found: number[] = [];
  for (const piece of field.split(',')) {
    const [from = '', to = from] = piece.split('-');
    if (!NUMBER.test(from) || !NUMBER.test(to)) return undefined;
    for (let each = Number(from); each <= Number(to); each += 1) found.push(each);
  }
  return found;
}

/** A time of day from a cron's hour and minute, written the locale's way. */
function clock(hour: number, minute: number, locale?: string): string {
  return formatTime(Date.UTC(2000, 0, 1, hour, minute), { now: 0, locale, timeZone: 'UTC' });
}

type Style = 'long' | 'short';

function weekdaysText(days: number[], style: Style): string {
  const unique = [...new Set(days.map((day) => day % 7))].sort();
  if (unique.join() === '1,2,3,4,5') return style === 'long' ? 'Every weekday' : 'Weekdays';
  const names = unique.map((day) => WEEKDAYS[day] ?? '');
  if (style === 'long') return `Every ${listWords(names)}`;
  return names.length === 1 ? `${names[0]}s` : names.map((name) => name.slice(0, 3)).join(', ');
}

function cronText(cron: string, style: Style, locale?: string): string {
  const [minute = '', hour = '', dayOfMonth = '', month = '', dayOfWeek = ''] = cron
    .trim()
    .split(/\s+/);
  const custom = `Custom schedule (${cron})`;
  if (month !== '*') return custom;
  const minuteStep = /^\*\/(\d+)$/.exec(minute);
  if (minuteStep && hour === '*' && dayOfMonth === '*' && dayOfWeek === '*')
    return `Every ${minuteStep[1]} minutes`;
  if (!NUMBER.test(minute)) return custom;
  const mm = minute.padStart(2, '0');
  if (dayOfMonth === '*' && dayOfWeek === '*') {
    if (hour === '*') return style === 'long' ? `Every hour at :${mm}` : `Hourly :${mm}`;
    const hourStep = /^\*\/(\d+)$/.exec(hour);
    if (hourStep) return `Every ${hourStep[1]} hours${minute === '0' ? '' : ` at :${mm}`}`;
  }
  const hours = numbers(hour);
  if (!hours) return custom;
  const times = listWords(hours.map((each) => clock(each, Number(minute), locale)));
  const at = style === 'long' ? ` at ${times}` : ` ${times}`;
  if (dayOfMonth === '*' && dayOfWeek === '*')
    return (style === 'long' ? 'Every day' : 'Daily') + at;
  const weekdays = numbers(dayOfWeek);
  if (dayOfMonth === '*' && weekdays) return weekdaysText(weekdays, style) + at;
  const days = numbers(dayOfMonth);
  if (dayOfWeek === '*' && days) {
    const which = listWords(days.map(ordinal));
    return (style === 'long' ? `On the ${which} of every month` : `${which} of month`) + at;
  }
  return custom;
}

/**
 * When a job runs, in words: "Every Monday at 9:00" (long) or "Mondays 9:00" (short). A pinned
 * zone is named, since its times are not this Mac's.
 */
export function describeSchedule(
  rule: ScheduleRule,
  timeZone: string | null,
  calendar: Calendar,
  style: Style = 'long',
): string {
  const zone = timeZone ? ` ${zoneName(timeZone)}${style === 'long' ? ' time' : ''}` : '';
  if (rule.kind === 'cron') return cronText(rule.cron, style, calendar.locale) + zone;
  const where: Calendar = timeZone ? { ...calendar, timeZone } : calendar;
  const relative = relativeDay(rule.at, where);
  const time = formatTime(rule.at, where);
  if (style === 'short')
    return `${relative ? capitalise(relative) : formatDay(rule.at, where)} ${time}${zone}`;
  const day = relative
    ? `${capitalise(relative)}, ${formatDay(rule.at, where)}`
    : formatDay(rule.at, where);
  return `${day} at ${time}${zone}`;
}

/** One word per status, the same in the card, the chat and the lists. */
export type StatusWord =
  | 'active'
  | 'running'
  | 'waiting'
  | 'retrying'
  | 'late'
  | 'failed'
  | 'skipped'
  | 'stopped'
  | 'paused'
  | 'finished'
  | 'deleted';

export const STATUS_LABEL: Record<StatusWord, string> = {
  active: 'Active',
  running: 'Running',
  waiting: 'Waiting on you',
  retrying: 'Retrying',
  late: 'Ran late',
  failed: 'Failed',
  skipped: 'Skipped',
  stopped: 'Stopped',
  paused: 'Paused',
  finished: 'Finished',
  deleted: 'Deleted',
};

/** How a job's latest run went, in a status word. */
export const lastRunWord = (run: NonNullable<ScheduledJob['lastRun']>): StatusWord =>
  run.state === 'finished' && run.late ? 'late' : run.state;

/**
 * The jobs a list in a chat shows, soonest first: its project's, everyone's or one agent's.
 * Another project's jobs never show, as an agent there can't see them either.
 */
export function jobsListed(
  jobs: readonly ScheduledJob[],
  list: { projectId: string; agentId: string | null },
): ScheduledJob[] {
  return jobs
    .filter(
      (job) =>
        job.status !== 'deleted' &&
        job.projectId === list.projectId &&
        (list.agentId === null || job.agentId === list.agentId),
    )
    .sort(
      (a, b) =>
        (a.nextRuns[0] ?? Number.MAX_SAFE_INTEGER) - (b.nextRuns[0] ?? Number.MAX_SAFE_INTEGER),
    );
}

/** A job's status: what the user did to it first, then how its latest run is going. */
export function jobStatus(job: ScheduledJob): StatusWord {
  if (job.status !== 'active') return job.status;
  const word = job.lastRun ? lastRunWord(job.lastRun) : 'active';
  // A finished, skipped or stopped run leaves the job simply active.
  return ['finished', 'skipped', 'stopped'].includes(word) ? 'active' : word;
}

/** How one run went, for the line over its post, e.g. "Try 2 of 3" or "Finished in 42s". */
export function runStatus(
  part: RunPart,
  message: Pick<Message, 'status'>,
  lastRun: ScheduledJob['lastRun'] | undefined,
  calendar: Calendar,
): { word: StatusWord; label: string } {
  const is = (word: StatusWord, label = STATUS_LABEL[word]) => ({ word, label });
  if (part.skipped) return is('skipped');
  if (part.retryAt) return is('retrying', `Try ${part.attempt + 1} of ${part.attempts}`);
  if (lastRun?.state === 'waiting') return is('waiting');
  if (message.status === 'streaming') {
    return part.attempt > 1
      ? is('running', `Try ${part.attempt} of ${part.attempts}`)
      : is('running');
  }
  if (part.error || message.status === 'failed') {
    return part.attempt > 1 ? is('failed', `Failed after ${part.attempt} tries`) : is('failed');
  }
  if (message.status === 'stopped') return is('stopped');
  if (part.late && part.startedAt)
    return is('late', `Ran late at ${formatTime(part.startedAt, calendar)}`);
  if (part.startedAt && part.finishedAt) {
    return is('finished', `Finished in ${formatDuration(part.finishedAt - part.startedAt)}`);
  }
  return is('finished');
}
