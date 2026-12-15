import { z } from 'zod';
import { Id, Timestamp } from './ids.js';

/**
 * Everything an agent brings to the user (SAFE-1, PRO-2..4): actions waiting for approval,
 * things it did and told, what it would have done in its shadow week, findings and digests.
 */
export const InboxKind = z.enum([
  'approval',
  'done',
  'shadow',
  'finding',
  'digest',
  'conflict',
  'goal',
]);
export type InboxKind = z.infer<typeof InboxKind>;

export const InboxStatus = z.enum(['pending', 'approved', 'rejected', 'dismissed', 'done']);
export type InboxStatus = z.infer<typeof InboxStatus>;

export const Evidence = z.object({
  label: z.string(),
  source: z.string(),
  url: z.string().optional(),
  /** When the data was read: stale work is never shown as current (PRO-7). */
  readAt: Timestamp.optional(),
});
export type Evidence = z.infer<typeof Evidence>;

/** An external action an agent wants to take: a tool and its exact input. */
export const ProposedAction = z.object({
  tool: z.string(),
  actionType: z.string(),
  label: z.string(),
  input: z.record(z.string(), z.unknown()),
});
export type ProposedAction = z.infer<typeof ProposedAction>;

export const InboxItem = z.object({
  id: Id,
  agentId: Id.nullable(),
  taskId: Id.nullable(),
  kind: InboxKind,
  title: z.string(),
  body: z.string(),
  /** Why it was raised (PRO-3). */
  why: z.string(),
  evidence: z.array(Evidence),
  action: ProposedAction.nullable(),
  /** What the item is about, by kind: the proposed goal's ID, or a finding's dedupe key. */
  ref: z.string().nullable(),
  status: InboxStatus,
  urgent: z.boolean(),
  note: z.string().nullable(),
  createdAt: Timestamp,
  decidedAt: Timestamp.nullable(),
});
export type InboxItem = z.infer<typeof InboxItem>;

export const DecideInboxItem = z.object({
  decision: z.enum(['approve', 'reject', 'dismiss']),
  note: z.string().max(2000).optional(),
  /** Approve with changes: replaces the action's input. */
  input: z.record(z.string(), z.unknown()).optional(),
});
export type DecideInboxItem = z.infer<typeof DecideInboxItem>;
