import { z } from 'zod';
import { Id, Timestamp } from './ids.js';
import { JobPart, JobsPart, RunPart } from './schedules.js';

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
  state: z.enum(['running', 'done', 'failed']),
});
export type ToolActivity = z.infer<typeof ToolActivity>;

/** What a message shows besides its text: tool steps, and scheduled jobs and their runs. */
export const MessagePart = z.discriminatedUnion('type', [ToolActivity, JobPart, JobsPart, RunPart]);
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

/** Something an agent wants to do outside tippi, waiting in the chat for the user (SAFE-2). */
export const Approval = z.object({
  id: Id,
  sessionId: Id,
  taskId: Id,
  agentId: Id,
  action: z.object({
    tool: z.string(),
    /** e.g. `email.send` */
    actionType: z.string(),
    /** One line a person can read, e.g. "Send an email to sam@example.com". */
    label: z.string(),
    input: z.record(z.string(), z.unknown()),
  }),
  /** `expired`: the agent stopped waiting before the user decided, so nothing was done. */
  status: z.enum(['pending', 'approved', 'declined', 'done', 'expired']),
  createdAt: Timestamp,
  decidedAt: Timestamp.nullable(),
});
export type Approval = z.infer<typeof Approval>;

export const DecideApproval = z.object({ decision: z.enum(['approve', 'decline']) });
export type DecideApproval = z.infer<typeof DecideApproval>;

export const NewSession = z.object({ agentId: Id, title: z.string().max(200).optional() });
export type NewSession = z.infer<typeof NewSession>;
