import { z } from 'zod';
import { Id, Timestamp } from './ids.js';
import { Task } from './task.js';

/** Five fields: minute, hour, day of month, month, day of week. No seconds field. */
export const CronExpression = z
  .string()
  .trim()
  .regex(/^\S+(\s+\S+){4}$/, 'expected five fields: minute hour day month weekday');

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** An IANA time zone such as `Europe/London`, so schedules follow daylight saving time. */
export const TimeZone = z.string().min(1).max(64).refine(isTimeZone, 'unknown time zone');

/**
 * What starts a playbook run (PB-3). "Run now" always works; a playbook without triggers runs
 * only when asked.
 */
export const PlaybookTrigger = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('schedule'), cron: CronExpression, timeZone: TimeZone }),
  /** A connector event, e.g. connector `gmail`, event `email.received`. */
  z.object({
    kind: z.literal('event'),
    connector: z.string().trim().min(1).max(100),
    event: z.string().trim().min(1).max(100),
  }),
]);
export type PlaybookTrigger = z.infer<typeof PlaybookTrigger>;

/** One step parsed from a playbook document. A checkpoint waits for the user's approval. */
export const PlaybookStep = z.object({ text: z.string(), checkpoint: z.boolean() });
export type PlaybookStep = z.infer<typeof PlaybookStep>;

/** Plain-English recurring work an agent follows (PB-2). The document is the source of truth. */
export const Playbook = z.object({
  id: Id,
  agentId: Id,
  title: z.string(),
  /** Markdown. Its numbered list items are the steps. */
  document: z.string(),
  triggers: z.array(PlaybookTrigger),
  /** Off: triggers don't fire. A playbook an agent drafts starts off until the user reviews it. */
  enabled: z.boolean(),
  steps: z.array(PlaybookStep),
  /** The next scheduled run, if any. */
  nextRunAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Playbook = z.infer<typeof Playbook>;

export const NewPlaybook = z.object({
  agentId: Id,
  title: z.string().trim().min(1).max(200),
  document: z.string().max(50_000),
  triggers: z.array(PlaybookTrigger).max(10),
  enabled: z.boolean().optional(),
});
export type NewPlaybook = z.infer<typeof NewPlaybook>;

export const UpdatePlaybook = NewPlaybook.omit({ agentId: true }).partial();
export type UpdatePlaybook = z.infer<typeof UpdatePlaybook>;

/** One run of a playbook (PB-4): its task, and the output of the steps finished so far. */
export const PlaybookRun = z.object({
  playbookId: Id,
  task: Task,
  output: z.string().nullable(),
});
export type PlaybookRun = z.infer<typeof PlaybookRun>;

export const SchedulePreview = z.object({ cron: CronExpression, timeZone: TimeZone });
export type SchedulePreview = z.infer<typeof SchedulePreview>;

export const UpcomingRuns = z.object({ runs: z.array(Timestamp) });
export type UpcomingRuns = z.infer<typeof UpcomingRuns>;
