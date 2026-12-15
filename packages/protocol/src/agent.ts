import { z } from 'zod';
import { Id, Timestamp } from './ids.js';
import { ModelChain, ModelChoice } from './models.js';

export const Access = z.object({
  connectors: z.array(z.string()),
  tools: z.array(z.string()),
});
export type Access = z.infer<typeof Access>;

export const AgentStatus = z.enum(['active', 'paused', 'fired']);

export const Agent = z.object({
  id: Id,
  workspaceId: Id,
  roleId: z.string().nullable(),
  roleVersion: z.string().nullable(),
  name: z.string(),
  jobDescription: z.string(),
  access: Access,
  manager: z.string(),
  /** Empty when every model it had was removed: it then asks for one. */
  models: z.array(ModelChoice).max(3),
  status: AgentStatus,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Agent = z.infer<typeof Agent>;

/**
 * The hiring fields (J2). Name and job description default from the role; models default to the
 * first model of the first source.
 */
export const HireAgent = z.object({
  roleId: z.string().optional(),
  name: z.string().min(1).max(80).optional(),
  jobDescription: z.string().min(1).max(20_000).optional(),
  access: Access.optional(),
  models: ModelChain.optional(),
});
export type HireAgent = z.infer<typeof HireAgent>;

export const UpdateAgent = HireAgent.omit({ roleId: true }).extend({
  status: z.enum(['active', 'paused']).optional(),
});
export type UpdateAgent = z.infer<typeof UpdateAgent>;

export const RoleSummary = z.object({
  id: z.string(),
  version: z.string(),
  name: z.string(),
  summary: z.string(),
  icon: z.string(),
  lead: z.boolean(),
  /** Prefills the new agent's personality, for the user to edit. */
  jobDescription: z.string(),
});
export type RoleSummary = z.infer<typeof RoleSummary>;

export const AgentUsage = z.object({
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  costMicros: z.number().int(),
  tasks: z.number().int(),
  timeMs: z.number().int(),
});
export type AgentUsage = z.infer<typeof AgentUsage>;
