import { join } from 'node:path';

/**
 * Host folders for workspace files (WS-2). Inside the sandbox the workspace folder is always
 * mounted at `/workspace`, so paths below it are the same on both sides.
 */
export const SANDBOX_ROOT = '/workspace';

export function workspaceDir(home: string, workspaceId: string): string {
  return join(home, 'workspaces', workspaceId);
}

/** Each session works in its own folder; `shared/` and `artifacts/` sit beside them. */
export function sessionPath(sessionId: string): string {
  return `sessions/${sessionId}`;
}
