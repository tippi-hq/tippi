import { z } from 'zod';
import { Id } from './ids.js';

export const TextSize = z.enum(['compact', 'default', 'large']);
export type TextSize = z.infer<typeof TextSize>;

export const SendKey = z.enum(['enter', 'meta-enter']);
export type SendKey = z.infer<typeof SendKey>;

/**
 * How the app looks and behaves, from Settings. The engine keeps them: the Mac app's page gets a
 * new origin each launch (the engine's port changes), so its own storage starts empty (TP-309).
 */
export const AppPreferences = z.object({
  textSize: TextSize,
  sendWith: SendKey,
  /** The agent a new chat starts with, or `last` for the one used last. */
  newChatAgent: z.union([z.literal('last'), Id]),
});
export type AppPreferences = z.infer<typeof AppPreferences>;

/** Only the choices that changed: the others stay as the engine has them. */
export const UpdateAppPreferences = AppPreferences.partial();
export type UpdateAppPreferences = z.infer<typeof UpdateAppPreferences>;

export const DEFAULT_APP_PREFERENCES: AppPreferences = {
  textSize: 'compact',
  sendWith: 'enter',
  newChatAgent: 'last',
};
