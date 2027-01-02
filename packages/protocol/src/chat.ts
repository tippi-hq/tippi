import { z } from 'zod';
import { ChromeDownloadPart, Handover } from './browser.js';
import { Id, Timestamp } from './ids.js';
import { PermissionMode, PermissionScope } from './permissions.js';
import { ChatMovedPart, InstructionsPart, ProjectCreatedPart, ProjectsPart } from './project.js';
import { JobPart, JobsPart, RunPart } from './schedules.js';

export const Session = z.object({
  id: Id,
  projectId: Id,
  /** The agent that answers here now. */
  agentId: Id,
  /** The agent that takes over once the reply under way is complete; null when none is waiting to. */
  pendingAgentId: Id.nullable().default(null),
  title: z.string(),
  createdAt: Timestamp,
  /** The chat's last activity: a message posted or a reply finished. */
  updatedAt: Timestamp,
  /** Changed since the user last opened it, in any app. */
  unread: z.boolean(),
  /** Null: its agent's mode, else the app-wide default. A change applies from the next message. */
  permissionMode: PermissionMode.nullable(),
  /** Hidden from the chat lists, and closed to new messages. Work already running finishes. */
  archivedAt: Timestamp.nullable(),
  /** When the user pinned it to the top of its project; null while it isn't pinned. */
  pinnedAt: Timestamp.nullable().default(null),
});
export type Session = z.infer<typeof Session>;

export const SetPermissionMode = z.object({ mode: PermissionMode.nullable() });
export type SetPermissionMode = z.infer<typeof SetPermissionMode>;

/** Assign the chat to another agent. Naming the one it has calls off a change still waiting. */
export const AssignChat = z.object({ agentId: Id });
export type AssignChat = z.infer<typeof AssignChat>;

/** Where the chat changed hands. `taken` is false when `to` had been paused or switched off by then. */
export const ChatAssignedPart = z.object({
  type: z.literal('chat-assigned'),
  from: Id,
  to: Id,
  /** The user picked `to` in the chat; otherwise they asked for it in a message. */
  picked: z.boolean(),
  taken: z.boolean(),
});
export type ChatAssignedPart = z.infer<typeof ChatAssignedPart>;

const StepBase = {
  /** Unique in its message. */
  id: z.string(),
  /** Where in the reply's text it happened: the text's length then. */
  at: z.number().int().nonnegative(),
  /** The step it belongs to, such as the coding agent call whose run it is part of. */
  parentId: z.string().optional(),
};

/** A tool call, as one line that opens to what went in and what came out, both shortened. */
export const ToolStep = z.object({
  type: z.literal('tool'),
  ...StepBase,
  tool: z.string(),
  /** What it does, for its icon and a run of steps' summary. */
  kind: z.enum(['read', 'edit', 'search', 'execute', 'fetch', 'other']),
  /** One line a person can read, e.g. "Searching the web for …". */
  label: z.string(),
  state: z.enum(['running', 'done', 'failed']),
  input: z.string().optional(),
  output: z.string().optional(),
  /** How many lines an edit put in and took out, when the agent said what was there before. */
  lines: z.object({ added: z.number().int(), removed: z.number().int() }).optional(),
});
export type ToolStep = z.infer<typeof ToolStep>;

/** What the agent thought between its words and tools. */
export const ThoughtStep = z.object({
  type: z.literal('thought'),
  ...StepBase,
  text: z.string(),
  startedAt: Timestamp,
  endedAt: Timestamp.optional(),
});

/** The agent's checklist, updated in place as it works. */
export const PlanStep = z.object({
  type: z.literal('plan'),
  ...StepBase,
  entries: z.array(
    z.object({ content: z.string(), status: z.enum(['pending', 'in_progress', 'completed']) }),
  ),
});

/** What a coding agent wrote during a job handed to it: shown under the call, not the reply. */
export const TextStep = z.object({ type: z.literal('text'), ...StepBase, text: z.string() });

/** How a reply was worked out, shown in order with its text (CHAT-2). */
export const ReplyStep = z.discriminatedUnion('type', [ToolStep, ThoughtStep, PlanStep, TextStep]);
export type ReplyStep = z.infer<typeof ReplyStep>;

/** What a message shows besides its text and steps: cards for jobs, runs and projects, and markers. */
export const MessagePart = z.discriminatedUnion('type', [
  JobPart,
  JobsPart,
  RunPart,
  ProjectCreatedPart,
  ProjectsPart,
  InstructionsPart,
  ChatMovedPart,
  ChatAssignedPart,
  ChromeDownloadPart,
]);
export type MessagePart = z.infer<typeof MessagePart>;

/** `name` is the file's name as the user sent it; `path` is where it was kept, unique in the chat. */
export const Attachment = z.object({
  name: z.string(),
  path: z.string(),
  mediaType: z.string(),
  size: z.number().int().nonnegative(),
  /** For an artifact the reply made: which version of it. */
  version: z.number().int().positive().optional(),
  versionId: Id.optional(),
});
export type Attachment = z.infer<typeof Attachment>;

/** The largest file that can be attached. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** How much of a file that comes in pieces is here, and what it became once it was attached. */
export const UploadProgress = z.object({
  size: z.number().int().nonnegative(),
  attachment: Attachment.optional(),
});
export type UploadProgress = z.infer<typeof UploadProgress>;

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
  steps: z.array(ReplyStep),
  /** While it is written: the last live event this copy includes. Later events add to it. */
  seq: z.number().int().optional(),
  attachments: z.array(Attachment),
  status: MessageStatus,
  /** What the app that sent it called it, to know its own message by. */
  sendId: z.string().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Message = z.infer<typeof Message>;

export const SendMessage = z.object({
  content: z.string().min(1).max(100_000),
  attachments: z.array(Attachment).max(20).default([]),
  /** New for each message. One sent again with the same ID, after its answer was lost, isn't added twice. */
  sendId: z.uuid().optional(),
});
export type SendMessage = z.infer<typeof SendMessage>;

/** Where an Always holds: the rest of the chat, or every chat in its project (SAFE-1). */
export const AlwaysIn = z.enum(['chat', 'project']);
export type AlwaysIn = z.infer<typeof AlwaysIn>;

/** Something the agent asks the user before doing, waiting in the chat for an answer (SAFE-2). */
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
    /** What the user's answer covers for the rest of the chat. Empty from before chat-wide answers. */
    covers: z.array(PermissionScope).default([]),
    /** Answers that refuse it besides its own: a Deny of `rm` refuses `bash -c 'rm …'`. */
    refusedBy: z.array(z.string()).default([]),
    /** Asked about this one call, and the answer isn't kept: how lifting a refusal is confirmed. */
    once: z.boolean().default(false),
    /**
     * What Always on its card can hold for. `chat`: Always in this chat or Always in this project.
     * `project` (an irreversible browser action): only the project, with Allow once beside it,
     * and its Deny holds for the call.
     */
    always: z.enum(['chat', 'project']).default('chat'),
    /** A browser tab handed to the user, approved as the page moves on or when handed back. */
    handover: Handover.optional(),
    /** A locked PDF the user unlocks by typing its password on the card (TP-308). */
    unlock: z.object({ path: z.string() }).optional(),
    /** A program the call needs, which is installed on the user's computer once they say so. */
    install: z.literal('chrome').optional(),
  }),
  /** `expired`: the agent stopped waiting before the user decided, so nothing was done. */
  status: z.enum(['pending', 'approved', 'declined', 'done', 'expired']),
  /** Where the user's Always holds, once they picked one: null for a Deny or a one-time answer. */
  alwaysIn: AlwaysIn.nullable().default(null),
  createdAt: Timestamp,
  decidedAt: Timestamp.nullable(),
});
export type Approval = z.infer<typeof Approval>;

/**
 * `approve` allows what the action covers in `alwaysIn`: the rest of the chat by default, or every
 * chat in the project. A card whose Always holds only for the project allows it there. `decline`
 * refuses it for the rest of the chat. `once` answers this call only, where its card offers that.
 */
export const DecideApproval = z.object({
  decision: z.enum(['approve', 'decline']),
  once: z.boolean().optional(),
  /** An unlock card's password. It opens the PDF in the engine and is never stored. */
  password: z.string().min(1).max(1024).optional(),
  alwaysIn: AlwaysIn.optional(),
});
export type DecideApproval = z.infer<typeof DecideApproval>;

/** Without `projectId`, the chat starts in the default project. */
export const NewSession = z.object({
  agentId: Id,
  projectId: Id.optional(),
  title: z.string().max(200).optional(),
});
export type NewSession = z.infer<typeof NewSession>;

/** Rename a chat, archive it or bring it back, or pin or unpin it. Archiving unpins it. */
export const UpdateSession = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
  })
  // A misspelt field would otherwise change nothing and still succeed.
  .refine((change) => Object.values(change).some((value) => value !== undefined), {
    message: 'Give a title, archived or pinned',
  });
export type UpdateSession = z.infer<typeof UpdateSession>;

/** A chat in the Mac menu bar's list (APP-1). */
export const RecentChat = z.object({
  sessionId: Id,
  title: z.string(),
  agentName: z.string(),
  status: z.enum(['waiting', 'running', 'unread', 'idle']),
  /** What the agent is doing while running, or asks of the user while waiting. */
  step: z.string().nullable(),
  updatedAt: Timestamp,
});
export type RecentChat = z.infer<typeof RecentChat>;

/**
 * Written on stdout, after the ready line, whenever the menu bar's list changes, for the Mac app
 * that started the engine. Notifications share the channel (DesktopNotice).
 */
export const RecentChatsLine = z.object({
  event: z.literal('chats'),
  chats: z.array(RecentChat).max(10),
});
export type RecentChatsLine = z.infer<typeof RecentChatsLine>;
