import { z } from 'zod';
import { Id, Timestamp } from './ids.js';

/** A path inside a workspace: relative, forward slashes, no `..`. */
export const WorkspacePath = z
  .string()
  .max(1024)
  .refine(
    (path) =>
      !path.startsWith('/') && !path.split('/').some((part) => part === '..' || part === '.'),
    'Must be a relative path inside the workspace',
  );

export const WorkspaceEntry = z.object({
  path: z.string(),
  name: z.string(),
  kind: z.enum(['file', 'dir']),
  size: z.number().int().nonnegative(),
  modifiedAt: Timestamp,
});
export type WorkspaceEntry = z.infer<typeof WorkspaceEntry>;

export const ArtifactVersion = z.object({
  id: Id,
  path: z.string(),
  version: z.number().int().positive(),
  size: z.number().int().nonnegative(),
  taskId: Id.nullable(),
  createdAt: Timestamp,
});
export type ArtifactVersion = z.infer<typeof ArtifactVersion>;

export const Workspace = z.object({ id: Id, name: z.string(), createdAt: Timestamp });
export type Workspace = z.infer<typeof Workspace>;

export const SandboxState = z.enum(['running', 'paused', 'stopped', 'missing', 'unavailable']);
export type SandboxState = z.infer<typeof SandboxState>;

export const SandboxStatus = z.object({ state: SandboxState, provider: z.string().nullable() });
export type SandboxStatus = z.infer<typeof SandboxStatus>;

/** The user runs a command in the workspace sandbox from the terminal pane. */
export const RunCommand = z.object({ command: z.string().min(1).max(10_000) });

/** Installs and services recorded in the workspace, so they are rebuilt anywhere (WS-5, WS-6). */
export const EnvironmentSpec = z.object({
  version: z.literal(1),
  installs: z.array(
    z.object({ manager: z.enum(['apt', 'npm', 'pip']), packages: z.array(z.string()) }),
  ),
  services: z.array(z.object({ name: z.string(), command: z.string(), cwd: z.string() })),
});
export type EnvironmentSpec = z.infer<typeof EnvironmentSpec>;
