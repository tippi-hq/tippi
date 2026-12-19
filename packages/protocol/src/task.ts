import { z } from 'zod';
import { Id, Timestamp } from './ids.js';
import { PermissionMode } from './permissions.js';

export const TaskState = z.enum([
  'created',
  'running',
  'waiting',
  'done',
  'failed',
  'expired',
  'discarded',
]);
export type TaskState = z.infer<typeof TaskState>;

export const FINAL_TASK_STATES: readonly TaskState[] = ['done', 'failed', 'expired', 'discarded'];

export const Stage = z.enum(['frame', 'work', 'check', 'release']);
export type Stage = z.infer<typeof Stage>;

export const TriggerKind = z.enum(['user', 'schedule', 'event', 'agent', 'self']);
export const Trigger = z.object({
  kind: TriggerKind,
  /** What fired it: a message id, schedule id, event id or requesting task id. */
  ref: z.string().optional(),
});
export type Trigger = z.infer<typeof Trigger>;

/** What a task may read and do. A child's scope is always the intersection with its parent's. */
export const Scope = z.object({
  tools: z.array(z.string()),
  connectors: z.array(z.string()),
  /** How it asks before acting. Absent counts as Manual, the stricter mode. */
  mode: PermissionMode.optional(),
});
export type Scope = z.infer<typeof Scope>;

/** Limits for a task. Absent means no limit beyond the parent's. Money is in micro-USD. */
export const Budget = z.object({
  tokens: z.number().int().nonnegative().optional(),
  costMicros: z.number().int().nonnegative().optional(),
  timeMs: z.number().int().nonnegative().optional(),
});
export type Budget = z.infer<typeof Budget>;

export const Usage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costMicros: z.number().int().nonnegative(),
  timeMs: z.number().int().nonnegative(),
});
export type Usage = z.infer<typeof Usage>;

export const EMPTY_USAGE: Usage = { inputTokens: 0, outputTokens: 0, costMicros: 0, timeMs: 0 };

/** Why a task is waiting, so signals can wake it, or which approval a running CLI agent holds. */
export const WaitReason = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approval'), approvalId: Id }),
  z.object({ kind: z.literal('until'), at: Timestamp }),
  z.object({ kind: z.literal('child'), taskId: Id }),
  z.object({
    kind: z.literal('user'),
    question: z.string(),
    /** Set when the task stopped after an error, not to ask something. */
    error: z.boolean().optional(),
  }),
]);
export type WaitReason = z.infer<typeof WaitReason>;

/** What an unfinished task means for its chat: working, or waiting for the user. */
export type ChatActivity = 'running' | 'waiting';

/** Waiting on the user, even in a call a running CLI agent holds, is not working; anything else is. */
export function chatActivityOf(task: Pick<Task, 'waitingFor'>): ChatActivity {
  const kind = task.waitingFor?.kind;
  return kind === 'approval' || kind === 'user' ? 'waiting' : 'running';
}

/** Small references a task's handlers need; never content. */
export const TaskInput = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
export type TaskInput = z.infer<typeof TaskInput>;

export const Task = z.object({
  id: Id,
  kind: z.string(),
  input: TaskInput,
  agentId: Id.nullable(),
  workspaceId: Id.nullable(),
  sessionId: Id.nullable(),
  parentId: Id.nullable(),
  rootId: Id,
  goal: z.string(),
  doneWhen: z.string(),
  trigger: Trigger,
  owner: z.string(),
  scope: Scope,
  budget: Budget,
  usage: Usage,
  expiresAt: Timestamp.nullable(),
  state: TaskState,
  stage: Stage,
  waitingFor: WaitReason.nullable(),
  result: z.unknown().nullable(),
  pausedAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Task = z.infer<typeof Task>;

/** One entry in a task's append-only journal. */
export const JournalEntry = z.object({
  id: Id,
  taskId: Id,
  seq: z.number().int().nonnegative(),
  kind: z.string(),
  stage: Stage,
  data: z.unknown(),
  createdAt: Timestamp,
});
export type JournalEntry = z.infer<typeof JournalEntry>;
