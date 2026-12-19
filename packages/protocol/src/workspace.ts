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

/** Where a workspace file is on the engine's machine: an absolute path, for the Mac app. */
export const FileLocation = z.object({ path: z.string().min(1) });
export type FileLocation = z.infer<typeof FileLocation>;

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

/** Whether commands can run sandboxed here, and with what (WS-3). Without it nothing runs. */
export const SandboxStatus = z.object({
  available: z.boolean(),
  /** `seatbelt` on a Mac, `bubblewrap` on Linux. */
  name: z.string().nullable(),
  problem: z.string().nullable(),
});
export type SandboxStatus = z.infer<typeof SandboxStatus>;

/** Settings › Workspace: where workspace folders are, and what undo keeps (WS-2, WS-11). */
export const WorkspaceSettings = z.object({
  folder: z.string(),
  sandbox: SandboxStatus,
  snapshots: z.object({ available: z.boolean(), bytes: z.number().int().nonnegative() }),
});
export type WorkspaceSettings = z.infer<typeof WorkspaceSettings>;

/** The user runs a command in the workspace sandbox from the terminal pane. */
export const RunCommand = z.object({ command: z.string().min(1).max(10_000) });
