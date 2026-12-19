import { z } from 'zod';
import { Approval, Message, ReplyStep, Session } from './chat.js';
import { Id } from './ids.js';
import { ScheduledJob } from './schedules.js';
import { Task } from './task.js';
import { UpdateStatus } from './updates.js';

/** Server → app events on the `/v1/events` WebSocket. Tokens stream here, never through the queue. */
export const ServerEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task'), task: Task }),
  z.object({ type: z.literal('session'), session: Session }),
  z.object({ type: z.literal('session.deleted'), sessionId: Id }),
  z.object({ type: z.literal('message'), message: Message }),
  /** Text added to a reply being written. `seq` orders a reply's live events. */
  z.object({
    type: z.literal('message.delta'),
    messageId: Id,
    sessionId: Id,
    seq: z.number().int(),
    delta: z.string(),
  }),
  /** A step of a reply being written, new or changed: it replaces the one with its ID. */
  z.object({
    type: z.literal('message.step'),
    messageId: Id,
    sessionId: Id,
    seq: z.number().int(),
    step: ReplyStep,
  }),
  /** Terminal output from a workspace sandbox, for the workspace pane (WS-4). */
  z.object({
    type: z.literal('sandbox.output'),
    workspaceId: Id,
    stream: z.enum(['command', 'stdout', 'stderr', 'exit']),
    data: z.string(),
  }),
  z.object({ type: z.literal('approval'), approval: Approval }),
  z.object({ type: z.literal('scheduled-job'), job: ScheduledJob }),
  z.object({ type: z.literal('updates'), status: UpdateStatus }),
]);
export type ServerEvent = z.infer<typeof ServerEvent>;
