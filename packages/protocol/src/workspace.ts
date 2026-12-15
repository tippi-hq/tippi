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
