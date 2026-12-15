import { z } from 'zod';
import { Message, ToolActivity } from './chat.js';
import { Id } from './ids.js';
import { Task } from './task.js';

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
]);
export type ServerEvent = z.infer<typeof ServerEvent>;
