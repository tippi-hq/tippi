import { z } from 'zod';
import { Id, Timestamp } from './ids.js';
import { Budget } from './task.js';

/** The proactivity ladder (PRO-5), lowest to highest autonomy. */
export const LadderLevel = z.enum(['notice', 'suggest', 'draft', 'do-then-tell', 'do-quietly']);
export type LadderLevel = z.infer<typeof LadderLevel>;

export const Access = z.object({
  connectors: z.array(z.string()),
  tools: z.array(z.string()),
});
export type Access = z.infer<typeof Access>;

/** Ladder level per action type, e.g. `email.send: draft`. Unlisted external actions need approval. */
export const Authority = z.record(z.string(), LadderLevel);
export type Authority = z.infer<typeof Authority>;

/** A cap on what one agent spends per calendar month, across all its tasks (SAFE-3). */
export const MonthlyLimit = z.object({
  tokens: z.number().int().positive().optional(),
  costMicros: z.number().int().positive().optional(),
});
export type MonthlyLimit = z.infer<typeof MonthlyLimit>;

/** A model alias such as `smart`; agents never name provider model IDs directly (AGT-3). */
export const ModelAliasName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

export const AgentStatus = z.enum(['active', 'paused', 'fired']);

export const Agent = z.object({
  id: Id,
  workspaceId: Id,
  roleId: z.string().nullable(),
  roleVersion: z.string().nullable(),
  name: z.string(),
  jobDescription: z.string(),
  access: Access,
  authority: Authority,
  manager: z.string(),
  /** Limits for each of the agent's tasks. */
  budget: Budget,
  monthlyLimit: MonthlyLimit,
  model: ModelAliasName,
  fallbackModel: ModelAliasName.nullable(),
  status: AgentStatus,
  shadowUntil: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Agent = z.infer<typeof Agent>;

/** The five hiring fields (J2) plus models. Every field defaults from the role. */
export const HireAgent = z.object({
  roleId: z.string().optional(),
  name: z.string().min(1).max(80).optional(),
  jobDescription: z.string().min(1).max(20_000).optional(),
  access: Access.optional(),
  authority: Authority.optional(),
  budget: Budget.optional(),
  monthlyLimit: MonthlyLimit.optional(),
  model: ModelAliasName.optional(),
  fallbackModel: ModelAliasName.nullable().optional(),
  /** Skip the first-week shadow mode. Defaults to false. */
  skipShadow: z.boolean().optional(),
});
export type HireAgent = z.infer<typeof HireAgent>;

export const UpdateAgent = HireAgent.omit({ roleId: true, skipShadow: true }).extend({
  status: z.enum(['active', 'paused']).optional(),
  /** End the shadow week now (false), or start a new one (true). */
  shadow: z.boolean().optional(),
});
export type UpdateAgent = z.infer<typeof UpdateAgent>;

export const RoleSummary = z.object({
  id: z.string(),
  version: z.string(),
  name: z.string(),
  summary: z.string(),
  icon: z.string(),
  lead: z.boolean(),
});
export type RoleSummary = z.infer<typeof RoleSummary>;

export const AgentUsage = z.object({
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  costMicros: z.number().int(),
  tasks: z.number().int(),
  timeMs: z.number().int(),
  /** Spent since the start of this calendar month, against the monthly limit. */
  thisMonth: z.object({ tokens: z.number().int(), costMicros: z.number().int() }),
});
export type AgentUsage = z.infer<typeof AgentUsage>;
