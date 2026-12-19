import { join } from 'node:path';

/** A workspace's folder (WS-2): `~/tippi/<workspace id>`. */
export function workspaceDir(workspaces: string, workspaceId: string): string {
  return join(workspaces, workspaceId);
}

/** Each session works in its own folder; `shared/` and `artifacts/` sit beside them. */
export function sessionPath(sessionId: string): string {
  return `sessions/${sessionId}`;
}
