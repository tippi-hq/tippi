import { z } from 'zod';
import { Id, Timestamp } from './ids.js';
import { ModelChain } from './models.js';

/** A path inside a project: relative, forward slashes, no `..`. */
export const ProjectPath = z
  .string()
  .max(1024)
  .refine(
    (path) =>
      !path.startsWith('/') && !path.split('/').some((part) => part === '..' || part === '.'),
    'Must be a relative path inside the project',
  );

export const ProjectEntry = z.object({
  path: z.string(),
  name: z.string(),
  kind: z.enum(['file', 'dir']),
  size: z.number().int().nonnegative(),
  modifiedAt: Timestamp,
});
export type ProjectEntry = z.infer<typeof ProjectEntry>;

/** Where a project file is on the engine's machine: an absolute path, for the Mac app. */
export const FileLocation = z.object({ path: z.string().min(1) });
export type FileLocation = z.infer<typeof FileLocation>;

/** One version of an artifact. `path` names the artifact; `file` is this version on disk. */
export const ArtifactVersion = z.object({
  id: Id,
  path: z.string(),
  file: z.string(),
  version: z.number().int().positive(),
  size: z.number().int().nonnegative(),
  taskId: Id.nullable(),
  createdAt: Timestamp,
});
export type ArtifactVersion = z.infer<typeof ArtifactVersion>;

/** A file an agent made for the user, in its chat's folder (WS-8). Versions are newest first. */
export const Artifact = z.object({
  path: z.string(),
  name: z.string(),
  mediaType: z.string(),
  sessionId: Id,
  /** The chat's title. */
  chat: z.string(),
  versions: z.array(ArtifactVersion).min(1),
});
export type Artifact = z.infer<typeof Artifact>;

/** Copy a chat's artifacts, every version, into a new folder in this one, by its absolute path. */
export const ExportArtifacts = z.object({ folder: z.string().min(1).max(4096) });
export type ExportArtifacts = z.infer<typeof ExportArtifacts>;

/** The icon a project shows beside its name: a Tabler icon's name, such as `rocket`. */
export const ProjectIcon = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use a Tabler icon name, such as rocket');
export const DEFAULT_PROJECT_ICON = 'folder';
export type ProjectIcon = z.infer<typeof ProjectIcon>;

/** Unique among the user's projects, ignoring case. */
export const ProjectName = z.string().trim().min(1).max(60);
export const ProjectInstructions = z.string().max(20_000);
/** Days a chat can go without activity before it is archived (TP-246). */
export const AutoArchiveDays = z.number().int().min(1).max(365);
export const DEFAULT_AUTO_ARCHIVE_DAYS = 30;

/** A folder outside ~/tippi that the project's agents may work in, by its absolute path. */
export const ProjectFolder = z.object({
  id: Id,
  path: z.string(),
  createdAt: Timestamp,
});
export type ProjectFolder = z.infer<typeof ProjectFolder>;

/** One area of work, with its own chats, files and memory (TP-280). */
export const Project = z.object({
  id: Id,
  name: z.string(),
  icon: ProjectIcon,
  instructions: z.string(),
  models: ModelChain,
  /** New chats start here until the user works in another; it can't be deleted. */
  isDefault: z.boolean(),
  /** Archived projects are read-only and their scheduled jobs are paused. */
  archivedAt: Timestamp.nullable(),
  /** Archive chats left without activity for `autoArchiveDays`. */
  autoArchive: z.boolean(),
  autoArchiveDays: AutoArchiveDays,
  /** The project's own folder, for showing: `~/tippi/<id>`, with `~` for the home folder. */
  folder: z.string(),
  folders: z.array(ProjectFolder),
  /** Agents switched on here. */
  agentIds: z.array(Id),
  /** Connector accounts switched on here. */
  connectorIds: z.array(Id),
  chats: z.number().int().nonnegative(),
  /** Scheduled jobs not deleted or finished. */
  jobs: z.number().int().nonnegative(),
  /** The last chat activity, or when it was made. */
  activeAt: Timestamp,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Project = z.infer<typeof Project>;

/** Picks left out start switched on: every agent and every connector account. */
export const NewProject = z.object({
  name: ProjectName,
  icon: ProjectIcon.optional(),
  instructions: ProjectInstructions.optional(),
  models: ModelChain.optional(),
  agentIds: z.array(Id).max(500).optional(),
  connectorIds: z.array(Id).max(500).optional(),
  folders: z.array(z.string().min(1).max(4096)).max(50).optional(),
  autoArchive: z.boolean().optional(),
  autoArchiveDays: AutoArchiveDays.optional(),
});
export type NewProject = z.infer<typeof NewProject>;

export const UpdateProject = z.object({
  name: ProjectName.optional(),
  icon: ProjectIcon.optional(),
  instructions: ProjectInstructions.optional(),
  models: ModelChain.optional(),
  agentIds: z.array(Id).max(500).optional(),
  connectorIds: z.array(Id).max(500).optional(),
  autoArchive: z.boolean().optional(),
  autoArchiveDays: AutoArchiveDays.optional(),
});
export type UpdateProject = z.infer<typeof UpdateProject>;

export const AddProjectFolder = z.object({ path: z.string().min(1).max(4096) });
export type AddProjectFolder = z.infer<typeof AddProjectFolder>;

export const DuplicateProject = z.object({ name: ProjectName });
export type DuplicateProject = z.infer<typeof DuplicateProject>;

/** Move a chat, with its files, to another project. */
export const MoveChat = z.object({ projectId: Id });
export type MoveChat = z.infer<typeof MoveChat>;

/** ⌘K: chats whose title or messages match, in every project, archived ones too. */
export const SearchQuery = z.object({ q: z.string().trim().min(1).max(200) });
export const SearchHit = z.object({
  sessionId: Id,
  projectId: Id,
  title: z.string(),
  /** The matching message, shortened around the match; null when the title matched. */
  snippet: z.string().nullable(),
  updatedAt: Timestamp,
});
export type SearchHit = z.infer<typeof SearchHit>;

/** An agent made a project because the user asked (the card offers Change picks and Open). */
export const ProjectCreatedPart = z.object({ type: z.literal('project-created'), projectId: Id });
/** The user asked an agent for their projects: shown as a table. */
export const ProjectsPart = z.object({ type: z.literal('projects') });
/** An agent changed its project's instructions; Undo puts `before` back. */
export const InstructionsPart = z.object({
  type: z.literal('instructions'),
  projectId: Id,
  before: z.string(),
  after: z.string(),
});
/** The user moved the chat here from another project. */
export const ChatMovedPart = z.object({
  type: z.literal('chat-moved'),
  from: Id,
  to: Id,
  /** Scheduled jobs that stayed behind, posting to a new chat there. */
  jobsStayed: z.number().int().nonnegative(),
});

/** Whether commands can run sandboxed here, and with what (WS-3). Without it nothing runs. */
export const SandboxStatus = z.object({
  available: z.boolean(),
  /** `seatbelt` on a Mac, `bubblewrap` on Linux. */
  name: z.string().nullable(),
  problem: z.string().nullable(),
});
export type SandboxStatus = z.infer<typeof SandboxStatus>;

/** Settings › Workspace: where project folders are, and what undo keeps (WS-2, WS-11). */
export const WorkspaceSettings = z.object({
  folder: z.string(),
  sandbox: SandboxStatus,
  snapshots: z.object({ available: z.boolean(), bytes: z.number().int().nonnegative() }),
});
export type WorkspaceSettings = z.infer<typeof WorkspaceSettings>;

/** The user runs a command in the project sandbox. */
export const RunCommand = z.object({ command: z.string().min(1).max(10_000) });
