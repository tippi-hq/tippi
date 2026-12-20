import { z } from 'zod';
import { Id, Timestamp } from './ids.js';
import { ModelChain } from './models.js';
import { PermissionMode } from './permissions.js';

export const Access = z.object({
  connectors: z.array(z.string()),
  tools: z.array(z.string()),
});
export type Access = z.infer<typeof Access>;

export const AgentStatus = z.enum(['active', 'paused', 'fired']);

/** Agents are hired for the whole app and switched on per project. */
export const Agent = z.object({
  id: Id,
  roleId: z.string().nullable(),
  roleVersion: z.string().nullable(),
  name: z.string(),
  jobDescription: z.string(),
  access: Access,
  manager: z.string(),
  /** Empty: it uses its project's models, or asks for one when every model it had was removed. */
  models: ModelChain,
  /** Null: the app-wide default. A chat's own mode wins over this. */
  permissionMode: PermissionMode.nullable(),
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
  /** The project it starts in, and where its greeting chat goes; the default project if left out. */
  projectId: Id.optional(),
  name: z.string().min(1).max(80).optional(),
  jobDescription: z.string().min(1).max(20_000).optional(),
  access: Access.optional(),
  models: ModelChain.optional(),
});
export type HireAgent = z.infer<typeof HireAgent>;

export const UpdateAgent = HireAgent.omit({ roleId: true, projectId: true }).extend({
  status: z.enum(['active', 'paused']).optional(),
  permissionMode: PermissionMode.nullable().optional(),
});
export type UpdateAgent = z.infer<typeof UpdateAgent>;

/** How the role picker groups roles, in this order. */
export const RoleCategory = z.enum(['work', 'engineering', 'growth', 'operations']);
export type RoleCategory = z.infer<typeof RoleCategory>;

export const RoleSummary = z.object({
  id: z.string(),
  version: z.string(),
  name: z.string(),
  /** The name a hired agent starts with. */
  agentName: z.string(),
  category: RoleCategory,
  summary: z.string(),
  /** SVG markup, to show as an image. */
  avatar: z.string(),
  /** A suggested first hire. */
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

/** How agents work together. With `askEachOther` off they can't ask, assign or schedule for each other. */
export const TeamSettings = z.object({ askEachOther: z.boolean() });
export type TeamSettings = z.infer<typeof TeamSettings>;
export const DEFAULT_TEAM_SETTINGS: TeamSettings = { askEachOther: true };
