import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { type ArtifactVersion, type WorkspaceEntry, WorkspacePath } from '@dotkin/protocol';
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
/** Engine bookkeeping inside the workspace: environment spec, artifact versions, logs. */
const INTERNAL = '.dotkin';
const VERSIONS = `${INTERNAL}/versions`;

/**
 * Workspace files on the host (WS-2, WS-8). The sandbox sees the same folder at `/workspace`.
 * Writes under `artifacts/` keep every version, so outputs have a history.
 */
export class WorkspaceFiles {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly home: string,
  ) {}

  root(workspaceId: string): string {
    return workspaceDir(this.home, workspaceId);
  }

  /** Absolute host path for a workspace path. Throws for anything that escapes the workspace. */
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

  async list(workspaceId: string, path = ''): Promise<WorkspaceEntry[]> {
    const dir = this.resolve(workspaceId, path);
    await mkdir(this.root(workspaceId), { recursive: true });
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
            path: relative(this.root(workspaceId), join(dir, name)).split(sep).join('/'),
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
      return await readFile(this.resolve(workspaceId, path));
    } catch (error) {
      if (isMissing(error)) throw new WorkspaceFileMissingError(path);
      throw error;
    }
  }

  async size(workspaceId: string, path: string): Promise<number> {
    try {
      return (await stat(this.resolve(workspaceId, path))).size;
    } catch (error) {
      if (isMissing(error)) throw new WorkspaceFileMissingError(path);
      throw error;
    }
  }

  /** Write a file. Under `artifacts/`, the new content becomes the next version. */
  async write(
    tenantId: string,
    workspaceId: string,
    path: string,
    content: Buffer,
    taskId: string | null = null,
  ): Promise<{ path: string; size: number; version: number | null }> {
    const full = this.resolve(workspaceId, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    if (!path.startsWith(ARTIFACTS)) return { path, size: content.length, version: null };
    const version = await this.#recordVersion(tenantId, workspaceId, path, content, taskId);
    return { path, size: content.length, version };
  }

  async remove(workspaceId: string, path: string): Promise<void> {
    if (path === '') throw new WorkspacePathError(path);
    await rm(this.resolve(workspaceId, path), { recursive: true, force: true });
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
    return readFile(this.resolve(workspaceId, `${VERSIONS}/${row.id}`, { internal: true }));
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
    const copy = this.resolve(workspaceId, `${VERSIONS}/${id}`, { internal: true });
    await mkdir(dirname(copy), { recursive: true });
    await copyFile(this.resolve(workspaceId, path), copy);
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

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
