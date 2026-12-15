import { z } from 'zod';
import { Message, ToolActivity } from './chat.js';
import { Id } from './ids.js';
import { InboxItem } from './inbox.js';
import { Task } from './task.js';
import { SandboxState } from './workspace.js';

/** Server → app events on the `/v1/events` WebSocket. Tokens stream here, never through the queue. */
export const ServerEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task'), task: Task }),
  z.object({ type: z.literal('journal'), taskId: Id }),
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
  z.object({ type: z.literal('inbox'), item: InboxItem }),
  /** Something worth interrupting the user for, outside quiet hours (PRO-4). Shells show it natively. */
  z.object({
    type: z.literal('notification'),
    title: z.string(),
    body: z.string(),
    itemId: Id.nullable(),
  }),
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
]);
export type ServerEvent = z.infer<typeof ServerEvent>;
