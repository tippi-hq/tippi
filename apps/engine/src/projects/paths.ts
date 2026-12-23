import { join, sep } from 'node:path';

/** A project's folder (WS-2): `~/tippi/<project id>`. */
export function projectDir(projects: string, projectId: string): string {
  return join(projects, projectId);
}

/** A path as people write it, with `~` for the home folder: `~/tippi/<id>`. */
export function withTilde(path: string, home: string): string {
  const root = home.endsWith(sep) ? home.slice(0, -1) : home;
  if (path === root) return '~';
  return path.startsWith(root + sep) ? `~${path.slice(root.length)}` : path;
}

/** Holds each chat's own folder, in the project folder. */
export const SESSIONS = 'sessions';

/** Each session works in its own folder; `shared/` sits beside them. */
export function sessionPath(sessionId: string): string {
  return `${SESSIONS}/${sessionId}`;
}

/** The chat whose folder a project path is in, if any. */
export function chatHolding(path: string): string | undefined {
  return /^sessions\/([^/]+)\/./.exec(path)?.[1];
}

/** Where a chat's artifacts are (TP-310). */
export function artifactsPath(sessionId: string): string {
  return `${sessionPath(sessionId)}/artifacts`;
}

/** The chat whose artifacts folder a project path is in, if any. */
export function artifactChat(path: string): string | undefined {
  return /^sessions\/([^/]+)\/artifacts\/./.exec(path)?.[1];
}
