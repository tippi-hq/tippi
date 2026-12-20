import { z } from 'zod';
import { Id, Timestamp } from './ids.js';

export const MemoryKind = z.enum(['fact', 'preference', 'person', 'business']);
export type MemoryKind = z.infer<typeof MemoryKind>;

/** Where a memory came from: the task that saved it, and whether the user wrote or changed it. */
export const MemorySource = z.object({
  taskId: Id.optional(),
  userEdited: z.boolean().optional(),
});
export type MemorySource = z.infer<typeof MemorySource>;

/** Something an agent remembers about the user, the business or its people (MEM-1). */
export const Memory = z.object({
  id: Id,
  /** Null: shared by every agent. */
  agentId: Id.nullable(),
  /** The project it was learned in; null for preferences, which are about the user everywhere. */
  projectId: Id.nullable(),
  kind: MemoryKind,
  /** Who or what it is about, e.g. a person's name. */
  subject: z.string().nullable(),
  content: z.string(),
  source: MemorySource,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Memory = z.infer<typeof Memory>;

const Subject = z.string().trim().min(1).max(120);
const Content = z.string().trim().min(1).max(2000);

/** A memory the user adds by hand (MEM-2). Anything but a preference needs its project. */
export const NewMemory = z.object({
  agentId: Id.nullable(),
  projectId: Id.nullable().optional(),
  kind: MemoryKind,
  subject: Subject.nullable().optional(),
  content: Content,
});
export type NewMemory = z.infer<typeof NewMemory>;

/** The user's change to a memory (MEM-2). `agentId: null` shares it with every agent. */
export const UpdateMemory = z.object({
  agentId: Id.nullable().optional(),
  projectId: Id.nullable().optional(),
  kind: MemoryKind.optional(),
  subject: Subject.nullable().optional(),
  content: Content.optional(),
});
export type UpdateMemory = z.infer<typeof UpdateMemory>;
