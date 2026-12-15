import { z } from 'zod';
import { Id, Timestamp } from './ids.js';

/** A standing goal (PRO-1): proposed by the agent, active once the user confirms it. */
export const GoalStatus = z.enum(['proposed', 'active', 'retired']);
export type GoalStatus = z.infer<typeof GoalStatus>;

export const Goal = z.object({
  id: Id,
  agentId: Id,
  text: z.string(),
  status: GoalStatus,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Goal = z.infer<typeof Goal>;

export const NewGoal = z.object({ text: z.string().trim().min(3).max(500) });
export type NewGoal = z.infer<typeof NewGoal>;

export const UpdateGoal = z.object({
  text: z.string().trim().min(3).max(500).optional(),
  status: GoalStatus.optional(),
});
export type UpdateGoal = z.infer<typeof UpdateGoal>;

/** Local wall-clock time, `HH:MM`. */
export const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** When the user hears from agents (PRO-4): two digests a day, and quiet hours. */
export const AttentionSettings = z.object({
  /** IANA time zone the times below are in. */
  timeZone: z.string().min(1),
  morningDigest: ClockTime,
  eveningDigest: ClockTime,
  quietHours: z.object({ start: ClockTime, end: ClockTime }).nullable(),
});
export type AttentionSettings = z.infer<typeof AttentionSettings>;
