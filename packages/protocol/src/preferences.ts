import { z } from 'zod';
import { Id, Timestamp } from './ids.js';

export const Theme = z.enum(['light', 'dark', 'system']);
export type Theme = z.infer<typeof Theme>;

export const TextSize = z.enum(['compact', 'default', 'large']);
export type TextSize = z.infer<typeof TextSize>;

export const SendKey = z.enum(['enter', 'meta-enter']);
export type SendKey = z.infer<typeof SendKey>;

/** An unsent message. Its attached files stay in the page, under `filesId`. */
export const SavedDraft = z.object({
  text: z.string(),
  /** The agent picked for a new chat. */
  agentId: z.string().optional(),
  filesId: z.string().nullable(),
});
export type SavedDraft = z.infer<typeof SavedDraft>;

/**
 * How the app looks and behaves, from Settings, and where the user left off in it. The engine
 * keeps them: the Mac app's page gets a new origin each launch (the engine's port changes), so
 * its own storage starts empty (TP-309, TP-312).
 */
export const AppPreferences = z.object({
  theme: Theme,
  textSize: TextSize,
  sendWith: SendKey,
  /** The agent a new chat starts with, or `last` for the one used last. */
  newChatAgent: z.union([z.literal('last'), Id]),
  /**
   * The tabs open along the top, by chat ID or `project:` and a project's, each with when it was
   * opened: the order they show in.
   */
  tabs: z.record(z.string(), Timestamp),
  /** When each open tab was last visited (TP-350). An engine from before it leaves it out. */
  tabVisits: z.record(z.string(), Timestamp).optional(),
  /** The projects showing their chats in the sidebar. */
  openProjects: z.record(z.string(), z.literal(true)),
  /** The project the user was last in: new chats start there. */
  lastProject: Id.nullable(),
  /** The side panel's width, or null for each tab's usual one. */
  paneWidth: z.number().int().positive().nullable(),
  /** Unsent messages, by chat ID or `new`. */
  drafts: z.record(z.string(), SavedDraft),
});
export type AppPreferences = z.infer<typeof AppPreferences>;

/** Only what changed: the rest stays as the engine has it. In a list, null removes an item. */
export const UpdateAppPreferences = AppPreferences.extend({
  tabs: z.record(z.string(), Timestamp.nullable()),
  tabVisits: z.record(z.string(), Timestamp.nullable()),
  openProjects: z.record(z.string(), z.literal(true).nullable()),
  drafts: z.record(z.string(), SavedDraft.nullable()),
}).partial();
export type UpdateAppPreferences = z.infer<typeof UpdateAppPreferences>;

export const DEFAULT_APP_PREFERENCES: AppPreferences = {
  theme: 'system',
  textSize: 'compact',
  sendWith: 'enter',
  newChatAgent: 'last',
  tabs: {},
  tabVisits: {},
  openProjects: {},
  lastProject: null,
  paneWidth: null,
  drafts: {},
};

/**
 * `kept` with `change` made to it. The engine and the page share it, so what shows at once is
 * what gets saved. Lists change item by item: a page that hasn't read them yet never empties them.
 */
export function changePreferences(
  kept: AppPreferences,
  change: UpdateAppPreferences,
): AppPreferences {
  return {
    ...kept,
    ...change,
    tabs: changeItems(kept.tabs, change.tabs),
    tabVisits: changeItems(kept.tabVisits, change.tabVisits),
    openProjects: changeItems(kept.openProjects, change.openProjects),
    drafts: changeItems(kept.drafts, change.drafts),
  };
}

/** Two changes as one, the later one winning. */
export function mergeChanges(
  first: UpdateAppPreferences,
  then: UpdateAppPreferences,
): UpdateAppPreferences {
  return {
    ...first,
    ...then,
    tabs: { ...first.tabs, ...then.tabs },
    tabVisits: { ...first.tabVisits, ...then.tabVisits },
    openProjects: { ...first.openProjects, ...then.openProjects },
    drafts: { ...first.drafts, ...then.drafts },
  };
}

function changeItems<Item>(
  kept: Record<string, Item> = {},
  change: Record<string, Item | null> = {},
): Record<string, Item> {
  const next = { ...kept };
  for (const [id, item] of Object.entries(change)) {
    if (item === null) delete next[id];
    else next[id] = item;
  }
  return next;
}
