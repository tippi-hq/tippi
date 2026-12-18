import { z } from 'zod';
import { Approval, Message, Session, ToolActivity } from './chat.js';
import { Id } from './ids.js';
import { ScheduledJob } from './schedules.js';
import { Task } from './task.js';
import { UpdateStatus } from './updates.js';
import { SandboxState } from './workspace.js';

/** Server → app events on the `/v1/events` WebSocket. Tokens stream here, never through the queue. */
export const ServerEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task'), task: Task }),
  z.object({ type: z.literal('session'), session: Session }),
  z.object({ type: z.literal('message'), message: Message }),
  z.object({
    type: z.literal('message.delta'),
    messageId: Id,
    sessionId: Id,
    delta: z.string(),
  }),
  z.object({
    type: z.literal('message.activity'),
    messageId: Id,
    sessionId: Id,
    activity: ToolActivity,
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
  z.object({ type: z.literal('sandbox.state'), workspaceId: Id, state: SandboxState }),
  /** The sandbox browser's page after an action, for the live browser view (WS-4). */
  z.object({
    type: z.literal('browser.frame'),
    workspaceId: Id,
    url: z.string(),
    title: z.string(),
    /** Base64 JPEG. */
    screenshot: z.string().optional(),
  }),
  z.object({ type: z.literal('updates'), status: UpdateStatus }),
]);
export type ServerEvent = z.infer<typeof ServerEvent>;
