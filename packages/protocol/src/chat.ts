import { z } from 'zod';
import { Id, Timestamp } from './ids.js';

export const Session = z.object({
  id: Id,
  workspaceId: Id,
  agentId: Id,
  title: z.string(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Session = z.infer<typeof Session>;

/** Tool activity shown in the chat (CHAT-2): what the agent is doing right now. */
export const ToolActivity = z.object({
  type: z.literal('tool'),
  callId: z.string(),
  tool: z.string(),
  /** One line a person can read, e.g. "Searching the web for …". */
  label: z.string(),
  state: z.enum(['running', 'done', 'failed', 'needs-approval']),
});
export type ToolActivity = z.infer<typeof ToolActivity>;

export const MessagePart = ToolActivity;
export type MessagePart = z.infer<typeof MessagePart>;

export const Attachment = z.object({
  name: z.string(),
  path: z.string(),
  mediaType: z.string(),
  size: z.number().int().nonnegative(),
});
export type Attachment = z.infer<typeof Attachment>;

export const MessageStatus = z.enum(['complete', 'streaming', 'failed', 'stopped']);

export const Message = z.object({
  id: Id,
  sessionId: Id,
  author: z.enum(['user', 'agent']),
  agentId: Id.nullable(),
  taskId: Id.nullable(),
  replyTo: Id.nullable(),
  content: z.string(),
  parts: z.array(MessagePart),
  attachments: z.array(Attachment),
  status: MessageStatus,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Message = z.infer<typeof Message>;

export const SendMessage = z.object({
  content: z.string().min(1).max(100_000),
  attachments: z.array(Attachment).max(20).default([]),
});
export type SendMessage = z.infer<typeof SendMessage>;

export const NewSession = z.object({ agentId: Id, title: z.string().max(200).optional() });
export type NewSession = z.infer<typeof NewSession>;
