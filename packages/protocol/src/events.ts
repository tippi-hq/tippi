import { z } from 'zod';
import { BrowserState, ChromeSetup } from './browser.js';
import { Approval, Message, ReplyStep, Session } from './chat.js';
import { Id } from './ids.js';
import { PhonesStatus } from './phones.js';
import { Project } from './project.js';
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
  /** Terminal output from a project sandbox. */
  z.object({
    type: z.literal('sandbox.output'),
    projectId: Id,
    stream: z.enum(['command', 'stdout', 'stderr', 'exit']),
    data: z.string(),
  }),
  z.object({ type: z.literal('approval'), approval: Approval }),
  z.object({ type: z.literal('project'), project: Project }),
  /** Gone with its chats, which every app drops too. */
  z.object({ type: z.literal('project.deleted'), projectId: Id }),
  z.object({ type: z.literal('scheduled-job'), job: ScheduledJob }),
  z.object({ type: z.literal('updates'), status: UpdateStatus }),
  /** The Chrome agents browse with: found, downloading, or downloaded (TP-301). */
  z.object({ type: z.literal('browser.setup'), setup: ChromeSetup }),
  /** A project's browser started, stopped or changed tabs. */
  z.object({ type: z.literal('browser'), browser: BrowserState }),
  /** Pairing moved on, a phone came or went, or the relay connection did. */
  z.object({ type: z.literal('phones'), status: PhonesStatus }),
]);
export type ServerEvent = z.infer<typeof ServerEvent>;
