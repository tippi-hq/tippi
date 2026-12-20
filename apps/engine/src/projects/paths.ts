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

/** Each session works in its own folder; `shared/` and `artifacts/` sit beside them. */
export function sessionPath(sessionId: string): string {
  return `sessions/${sessionId}`;
}
