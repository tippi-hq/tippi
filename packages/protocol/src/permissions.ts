import { z } from 'zod';

/**
 * How a chat's agent asks before it acts (SAFE-2). In both modes the agent asks when it flags a
 * call `ask_first`; Manual also asks the first time each connector action or MCP tool that changes
 * something is used in a chat.
 */
export const PermissionMode = z.enum(['auto', 'manual']);
export type PermissionMode = z.infer<typeof PermissionMode>;

export const DEFAULT_PERMISSION_MODE: PermissionMode = 'manual';

/** The app-wide default: a chat takes its own mode, else its agent's, else this one. */
export const PermissionSettings = z.object({ mode: PermissionMode });
export type PermissionSettings = z.infer<typeof PermissionSettings>;

/** What one answer covers in a chat: a tool, or one command name such as `rm`. */
export const PermissionScope = z.object({
  key: z.string(),
  /** e.g. "Gmail: Send email", or "rm commands". */
  label: z.string(),
});
export type PermissionScope = z.infer<typeof PermissionScope>;
