import { z } from 'zod';
import { Id, Timestamp } from './ids.js';

/** When a job runs: once at a moment, or on a five-field cron pattern. */
export const ScheduleRule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('once'), at: Timestamp }),
  z.object({ kind: z.literal('cron'), cron: z.string().trim().min(9).max(100) }),
]);
export type ScheduleRule = z.infer<typeof ScheduleRule>;

/** An IANA zone such as `America/New_York`. */
export const TimeZone = z.string().trim().min(1).max(64);

export const IfMissed = z.enum(['run', 'skip']);
export type IfMissed = z.infer<typeof IfMissed>;

export const ScheduledJobStatus = z.enum(['active', 'paused', 'finished', 'deleted']);
export type ScheduledJobStatus = z.infer<typeof ScheduledJobStatus>;

/** Where a job's latest run is. Waiting means it waits on the user, e.g. for an approval. */
export const RunState = z.enum([
  'running',
  'waiting',
  'retrying',
  'finished',
  'failed',
  'skipped',
  'stopped',
]);
export type RunState = z.infer<typeof RunState>;

export const LastRun = z.object({
  messageId: Id,
  state: RunState,
  /** Ran more than a few minutes after it was due, because the Mac was asleep or tippi closed. */
  late: z.boolean(),
  dueAt: Timestamp,
  startedAt: Timestamp.nullable(),
  error: z.string().nullable(),
});
export type LastRun = z.infer<typeof LastRun>;

/**
 * Work an agent does at set times, set up in a chat (one-time or repeating). Each run is a task
 * with the owner agent's access, never more than its creator's, and posts in that chat.
 */
export const ScheduledJob = z.object({
  id: Id,
  projectId: Id,
  agentId: Id,
  sessionId: Id,
  /** The agent that set it up, or null when the user asked for it. */
  createdBy: Id.nullable(),
  name: z.string(),
  instruction: z.string(),
  rule: ScheduleRule,
  /** Pinned zone, or null to follow the Mac's current zone. */
  timeZone: TimeZone.nullable(),
  ifMissed: IfMissed,
  status: ScheduledJobStatus,
  /** The next three run times; empty when paused, finished or deleted. */
  nextRuns: z.array(Timestamp),
  lastRun: LastRun.nullable(),
  /** Connectors its runs may use: the owner agent's, within the creator's. */
  connectors: z.array(z.string()),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ScheduledJob = z.infer<typeof ScheduledJob>;

export const ScheduledJobsQuery = z.object({
  agentId: Id.optional(),
  sessionId: Id.optional(),
  projectId: Id.optional(),
  /** Finished jobs are left out unless asked for; deleted ones always are. */
  finished: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});
export type ScheduledJobsQuery = z.input<typeof ScheduledJobsQuery>;

export const UpdateScheduledJob = z
  .object({
    name: z.string().trim().min(1).max(120),
    instruction: z.string().trim().min(1).max(4000),
    rule: ScheduleRule,
    timeZone: TimeZone.nullable(),
    ifMissed: IfMissed,
    agentId: Id,
  })
  .partial();
export type UpdateScheduledJob = z.infer<typeof UpdateScheduledJob>;

/** Plain words for when a job runs, e.g. "every Monday at 10am", read by the owner agent's model. */
export const InterpretSchedule = z.object({ when: z.string().trim().min(1).max(200) });
export type InterpretSchedule = z.infer<typeof InterpretSchedule>;

export const InterpretedSchedule = z.object({
  rule: ScheduleRule,
  timeZone: TimeZone.nullable(),
  nextRuns: z.array(Timestamp),
});
export type InterpretedSchedule = z.infer<typeof InterpretedSchedule>;

/** A job's card in its chat: posted when it is set up, in full when asked, or after an edit. */
export const JobPart = z.object({
  type: z.literal('job'),
  jobId: Id,
  view: z.enum(['card', 'details', 'updated']),
  /** For an edit, what changed in a few words, e.g. "if missed, skip". */
  note: z.string().max(200).optional(),
});
export type JobPart = z.infer<typeof JobPart>;

/** A list of jobs an agent posts when asked what is scheduled. */
export const JobsPart = z.object({
  type: z.literal('jobs'),
  agentId: Id.nullable(),
  finished: z.boolean(),
});
export type JobsPart = z.infer<typeof JobsPart>;

/** The line over a run's post: which job, when it was due and how the run went. */
export const RunPart = z.object({
  type: z.literal('run'),
  jobId: Id,
  name: z.string(),
  /** Started with Run now rather than by the schedule. */
  manual: z.boolean(),
  dueAt: Timestamp,
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
  late: z.boolean(),
  /** Not run: missed while the job skips missed runs, or the previous run was still going. */
  skipped: z.enum(['missed', 'overlap']).nullable(),
  attempt: z.number().int().positive(),
  attempts: z.number().int().positive(),
  /** Set while waiting to try again after a failed try. */
  retryAt: Timestamp.nullable(),
  error: z.string().nullable(),
  /** The next run after this one, for "Next run …" lines. */
  nextRunAt: Timestamp.nullable(),
});
export type RunPart = z.infer<typeof RunPart>;
