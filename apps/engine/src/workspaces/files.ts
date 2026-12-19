import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { type ArtifactVersion, type WorkspaceEntry, WorkspacePath } from '@tippi/protocol';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import { workspaceDir } from './paths.js';

/** Files outside the workspace, or engine bookkeeping, are never served or written. */
export class WorkspacePathError extends Error {
  constructor(path: string) {
    super(`Not a path inside the workspace: ${path}`);
    this.name = 'WorkspacePathError';
  }
}

export class WorkspaceFileMissingError extends Error {
  constructor(path: string) {
    super(`No such file: ${path}`);
    this.name = 'WorkspaceFileMissingError';
  }
}

const ARTIFACTS = 'artifacts/';
/** Engine bookkeeping inside the workspace: artifact versions. Read-only in the sandbox. */
const INTERNAL = '.tippi';
const VERSIONS = `${INTERNAL}/versions`;

/**
 * Workspace files (WS-2, WS-8), in the same folder sandboxed commands work in. Writes under
 * `artifacts/` keep every version, so outputs have a history.
 */
export class WorkspaceFiles {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    /** The folder workspace folders live in (`~/tippi`). */
    private readonly workspaces: string,
  ) {}

  root(workspaceId: string): string {
    return workspaceDir(this.workspaces, workspaceId);
  }

  /** Absolute path for a workspace path. Throws for anything that escapes the workspace. */
  resolve(workspaceId: string, path: string, options: { internal?: boolean } = {}): string {
    const parsed = WorkspacePath.safeParse(path);
    if (!parsed.success) throw new WorkspacePathError(path);
    if (!options.internal && (path === INTERNAL || path.startsWith(`${INTERNAL}/`))) {
      throw new WorkspacePathError(path);
    }
    const root = this.root(workspaceId);
    const full = resolve(root, path);
    if (full !== root && !full.startsWith(root + sep)) throw new WorkspacePathError(path);
    return full;
  }

  /**
   * `resolve`, and the file it really names is in the workspace too: its real path. Sandboxed
   * commands can make symlinks, and the engine's own reads and writes must not follow one out of
   * the workspace.
   */
  async #real(workspaceId: string, path: string, options: { internal?: boolean } = {}) {
    const full = this.resolve(workspaceId, path, options);
    const root = this.root(workspaceId);
    await mkdir(root, { recursive: true });
    const realRoot = await realpath(root);
    for (let at = full; ; at = dirname(at)) {
      let real: string;
      try {
        real = await realpath(at);
      } catch (error) {
        if (!isMissing(error)) throw error;
        // A symlink to nowhere: writing through it would create its target, wherever that is.
        if (
          await lstat(at).then(
            () => true,
            () => false,
          )
        )
          throw new WorkspacePathError(path);
        continue;
      }
      if (real !== realRoot && !real.startsWith(realRoot + sep)) {
        throw new WorkspacePathError(path);
      }
      // The real path from here on, so nothing renamed into a symlink later is followed.
      const result = join(real, relative(at, full));
      const inside = relative(realRoot, result).split(sep);
      if (!options.internal && inside[0] === INTERNAL) throw new WorkspacePathError(path);
      return result;
    }
  }

  /** A folder in the workspace, made if missing: where a command starts. */
  async folder(workspaceId: string, path: string): Promise<string> {
    const full = await this.#real(workspaceId, path);
    await mkdir(full, { recursive: true });
    return full;
  }

  async list(workspaceId: string, path = ''): Promise<WorkspaceEntry[]> {
    const dir = await this.#real(workspaceId, path);
    const root = await realpath(this.root(workspaceId));
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const entries = await Promise.all(
      names
        .filter((name) => !(path === '' && name === INTERNAL))
        .map(async (name) => {
          const info = await stat(join(dir, name));
          return {
            path: relative(root, join(dir, name)).split(sep).join('/'),
            name,
            kind: info.isDirectory() ? ('dir' as const) : ('file' as const),
            size: info.isDirectory() ? 0 : info.size,
            modifiedAt: Math.round(info.mtimeMs),
          };
        }),
    );
    return entries.sort((a, b) =>
      a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1,
    );
  }

  async read(workspaceId: string, path: string): Promise<Buffer> {
    try {
      return await readNoFollow(await this.#real(workspaceId, path));
    } catch (error) {
      if (isMissing(error)) throw new WorkspaceFileMissingError(path);
      throw error;
    }
  }

  /**
   * Where a file really is on disk, for the Mac app to open it with its default app. A symlink
   * is never the answer: the app would follow it wherever it points.
   */
  async location(workspaceId: string, path: string): Promise<string> {
    const full = await this.#real(workspaceId, path);
    const info = await lstat(full).catch((error: unknown) => {
      if (isMissing(error)) throw new WorkspaceFileMissingError(path);
      throw error;
    });
    if (!info.isFile()) throw new WorkspaceFileMissingError(path);
    return full;
  }

  /** Write a file. Under `artifacts/`, the new content becomes the next version. */
  async write(
    tenantId: string,
    workspaceId: string,
    path: string,
    content: Buffer,
    taskId: string | null = null,
  ): Promise<{ path: string; size: number; version: number | null }> {
    const full = await this.#real(workspaceId, path);
    await mkdir(dirname(full), { recursive: true });
    await replaceFile(full, content, path);
    if (!path.startsWith(ARTIFACTS)) return { path, size: content.length, version: null };
    const version = await this.#recordVersion(tenantId, workspaceId, path, content, taskId);
    return { path, size: content.length, version };
  }

  /** Delete a file or folder. A symlink is removed itself, never what it points to. */
  async remove(workspaceId: string, path: string): Promise<void> {
    if (path === '') throw new WorkspacePathError(path);
    this.resolve(workspaceId, path);
    const parent = posix.dirname(path);
    const folder = await this.#real(workspaceId, parent === '.' ? '' : parent);
    await rm(join(folder, posix.basename(path)), { recursive: true, force: true });
  }

  async versions(tenantId: string, workspaceId: string, path: string): Promise<ArtifactVersion[]> {
    const rows = await this.db.kysely
      .selectFrom('artifact_versions')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', workspaceId)
      .where('path', '=', path)
      .orderBy('version', 'desc')
      .execute();
    return rows.map(versionFromRow);
  }

  /** Artifacts a task wrote: shown with its reply (CHAT-3). */
  async artifactsOf(tenantId: string, taskId: string): Promise<ArtifactVersion[]> {
    const rows = await this.db.kysely
      .selectFrom('artifact_versions')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .orderBy('created_at')
      .execute();
    return rows.map(versionFromRow);
  }

  async readVersion(tenantId: string, workspaceId: string, versionId: string): Promise<Buffer> {
    const row = await this.db.kysely
      .selectFrom('artifact_versions')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', versionId)
      .executeTakeFirst();
    if (!row) throw new WorkspaceFileMissingError(versionId);
    return readNoFollow(await this.#real(workspaceId, `${VERSIONS}/${row.id}`, { internal: true }));
  }

  async #recordVersion(
    tenantId: string,
    workspaceId: string,
    path: string,
    content: Buffer,
    taskId: string | null,
  ): Promise<number> {
    const sha256 = createHash('sha256').update(content).digest('hex');
    const id = newId();
    const copy = await this.#real(workspaceId, `${VERSIONS}/${id}`, { internal: true });
    await mkdir(dirname(copy), { recursive: true });
    await writeFile(copy, content, { flag: 'wx' });
    return transaction(this.db, async (tx) => {
      const latest = await tx.db
        .selectFrom('artifact_versions')
        .select(['version', 'sha256'])
        .where('workspace_id', '=', workspaceId)
        .where('path', '=', path)
        .orderBy('version', 'desc')
        .executeTakeFirst();
      // Writing identical bytes again is not a new version.
      if (latest?.sha256 === sha256) {
        await rm(copy, { force: true });
        return latest.version;
      }
      const version = (latest?.version ?? 0) + 1;
      await tx.db
        .insertInto('artifact_versions')
        .values({
          id,
          tenant_id: tenantId,
          workspace_id: workspaceId,
          path,
          version,
          size: content.length,
          sha256,
          task_id: taskId,
          created_at: this.clock.now(),
        })
        .execute();
      return version;
    });
  }
}

function versionFromRow(row: {
  id: string;
  path: string;
  version: number;
  size: number;
  task_id: string | null;
  created_at: number;
}): ArtifactVersion {
  return {
    id: row.id,
    path: row.path,
    version: Number(row.version),
    size: Number(row.size),
    taskId: row.task_id,
    createdAt: Number(row.created_at),
  };
}

/**
 * Background processes keep running in the workspace, so a checked path's last part can turn
 * into a symlink before the engine opens it: reads refuse one.
 */
async function readNoFollow(full: string): Promise<Buffer> {
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/**
 * Writes go to a new file in the checked folder, renamed into place: a rename replaces a symlink
 * (or a hard link) instead of writing through it. The file keeps its permissions.
 */
async function replaceFile(full: string, content: Buffer, path: string): Promise<void> {
  const folder = dirname(full);
  // Not named after the file: a long name plus a suffix could pass the 255-byte limit.
  const temp = join(folder, `.tippi-${newId()}.tmp`);
  await writeFile(temp, content, { flag: 'wx' });
  try {
    const existing = await lstat(full).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (existing?.isFile()) await chmod(temp, existing.mode & 0o7777);
    // The folder may have been swapped for a symlink since it was checked.
    if ((await realpath(folder)) !== folder) throw new WorkspacePathError(path);
    await rename(temp, full);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
