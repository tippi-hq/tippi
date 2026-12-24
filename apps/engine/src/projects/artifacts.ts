import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { Artifact, ArtifactVersion } from '@tippi/protocol';
import type { Selectable } from 'kysely';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import type { ArtifactVersionRow } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import { log } from '../log.js';
import {
  type FilePart,
  ProjectFileMissingError,
  type ProjectFiles,
  type ReadLimits,
  VERSIONS,
} from './files.js';
import { mediaTypeOf } from './media-types.js';
import { artifactChat, artifactsPath } from './paths.js';
import { ProjectError } from './project-error.js';

type Row = Selectable<ArtifactVersionRow>;

/** The chat whose artifacts these are, and the task that makes them, if one does. */
export interface ArtifactOwner {
  tenantId: string;
  projectId: string;
  sessionId: string;
  taskId: string | null;
}

/** A folder of generated files, such as a built site, isn't hundreds of results for the user. */
const MAX_NEW_PER_CHECK = 50;
/** Files past this are left in the folder without a version: each is read whole. */
const MAX_BYTES = 500 * 1024 * 1024;

/**
 * A chat's artifacts (WS-8, TP-310): the files its agents made for the user, in the chat's own
 * `artifacts/` folder. Version 1 keeps the plain name and later ones get files of their own
 * (`Report.pdf`, `Report v2.pdf`), so any version can be opened or dragged out. The engine keeps
 * a copy of each out of the agents' reach, to put back a version written over.
 */
export class Artifacts {
  /** One change to a chat's artifacts at a time, so two never take the same version. */
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly files: ProjectFiles,
  ) {}

  /** Keep `content` as the artifact at `path`: its first version, or its next if it changed. */
  record(owner: ArtifactOwner, path: string, content: Buffer): Promise<ArtifactVersion> {
    return this.#serial(owner, async () => {
      // What a command left there came first, so it takes its version first.
      const rows = await this.#rows(owner);
      const name = rows.find((row) => sameName(row.file, path))?.path;
      for (const row of rows.filter((each) => each.path === name)) {
        const changed = await this.#onDisk(owner, row.file);
        if (changed) await this.#keepChange(owner, row, changed);
      }
      const unrecorded = name ? undefined : await this.#onDisk(owner, path);
      if (unrecorded) await this.#record(owner, path, unrecorded, true);
      return this.#record(owner, path, content);
    });
  }

  /** Move, copy out or delete the chat while nothing changes its artifacts. */
  exclusive<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.#queues.get(sessionId) ?? Promise.resolve()).then(work, work);
    this.#queues.set(sessionId, run);
    const clear = () => {
      if (this.#queues.get(sessionId) === run) this.#queues.delete(sessionId);
    };
    run.then(clear, clear);
    return run;
  }

  /**
   * Copy a file of the project into the chat's artifacts, under its own name. Saving a name again
   * is the artifact's next version. A file already there is recorded where it is.
   */
  async save(owner: ArtifactOwner, path: string, content: Buffer): Promise<ArtifactVersion> {
    if (artifactChat(path) === owner.sessionId) {
      await this.check(owner);
      const rows = await this.#rows(owner);
      const name = rows.find((row) => sameName(row.file, path))?.path;
      const latest = newest(rows.filter((row) => row.path === name));
      return latest ? toVersion(latest) : this.record(owner, path, content);
    }
    const target = `${artifactsPath(owner.sessionId)}/${posix.basename(path)}`;
    return this.record(owner, target, content);
  }

  /**
   * Record what commands and coding agents left in the chat's artifacts folder: a new file is a
   * new artifact, and a version written over becomes the next one, with the old put back. The row
   * is committed before the files change, so a check first puts back versions missing from the
   * folder: what an earlier one, cut short, left to do.
   */
  check(owner: ArtifactOwner): Promise<void> {
    return this.#serial(owner, async () => {
      for (const row of await this.#rows(owner)) {
        if (!(await this.files.has(owner.projectId, row.file))) {
          await this.#putBack(owner.projectId, row);
        }
      }
      const folder = artifactsPath(owner.sessionId);
      let added = 0;
      for (const file of await this.files.walk(owner.projectId, folder)) {
        if (file.size > MAX_BYTES) {
          log.warn('artifacts.too_big', { sessionId: owner.sessionId, size: file.size });
          continue;
        }
        const content = await this.#onDisk(owner, file.path);
        if (!content) continue;
        const known = (await this.#rows(owner)).find((row) => sameName(row.file, file.path));
        if (known?.file === file.path) await this.#keepChange(owner, known, content);
        else if (known) await this.#takeVariant(owner, known, file.path, content);
        else if (++added <= MAX_NEW_PER_CHECK) await this.#record(owner, file.path, content, true);
      }
      if (added > MAX_NEW_PER_CHECK) {
        log.warn('artifacts.too_many', { sessionId: owner.sessionId, found: added });
      }
    });
  }

  /**
   * Delete an artifact with every version. Its files go before its rows: cut short, it is still
   * listed and can be deleted again, rather than its files coming back as new artifacts.
   */
  remove(owner: ArtifactOwner, path: string): Promise<boolean> {
    return this.#serial(owner, async () => {
      const rows = (await this.#rows(owner)).filter((row) => row.path === path);
      if (rows.length === 0) return false;
      for (const row of rows) await this.files.remove(owner.projectId, row.file);
      const ids = rows.map((row) => row.id);
      await transaction(this.db, (tx) =>
        tx.db.deleteFrom('artifact_versions').where('id', 'in', ids).execute(),
      );
      await this.removeCopies(owner.projectId, ids);
      return true;
    });
  }

  /** The artifacts of a chat, or of every chat in a project, last changed first. */
  async list(
    tenantId: string,
    where: { sessionId: string } | { projectId: string },
  ): Promise<Artifact[]> {
    const rows = await this.db.kysely
      .selectFrom('artifact_versions')
      .innerJoin('sessions', 'sessions.id', 'artifact_versions.session_id')
      .selectAll('artifact_versions')
      .select('sessions.title as chat')
      .where('artifact_versions.tenant_id', '=', tenantId)
      .where((eb) =>
        'sessionId' in where
          ? eb('artifact_versions.session_id', '=', where.sessionId)
          : eb('artifact_versions.project_id', '=', where.projectId),
      )
      .orderBy('artifact_versions.created_at', 'desc')
      .orderBy('artifact_versions.version', 'desc')
      .execute();
    const byPath = new Map<string, Artifact>();
    for (const row of rows) {
      if (!row.session_id) continue;
      const artifact = byPath.get(row.path) ?? {
        path: row.path,
        name: posix.basename(row.path),
        mediaType: mediaTypeOf(row.path),
        sessionId: row.session_id,
        chat: row.chat,
        versions: [],
      };
      artifact.versions.push(toVersion(row));
      byPath.set(row.path, artifact);
    }
    return [...byPath.values()];
  }

  /** The versions a task made: shown with its reply (CHAT-3). */
  async ofTask(tenantId: string, taskId: string): Promise<ArtifactVersion[]> {
    const rows = await this.db.kysely
      .selectFrom('artifact_versions')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .orderBy('created_at')
      .orderBy('version')
      .execute();
    return rows.map(toVersion);
  }

  /** A version's bytes, from the engine's own copy: the file on disk may have been changed. */
  async read(
    tenantId: string,
    projectId: string,
    versionId: string,
    limits?: ReadLimits,
  ): Promise<{ version: ArtifactVersion } & FilePart> {
    const row = await this.db.kysely
      .selectFrom('artifact_versions')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', projectId)
      .where('id', '=', versionId)
      .executeTakeFirst();
    if (!row) throw new ProjectFileMissingError(versionId);
    return { version: toVersion(row), ...(await this.#copy(projectId, row.id, limits)) };
  }

  /** Forget a deleted chat's versions. Returns their IDs, whose copies `removeCopies` deletes. */
  async forget(tx: Tx, tenantId: string, sessionId: string): Promise<string[]> {
    const rows = await tx.db
      .deleteFrom('artifact_versions')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .returning('id')
      .execute();
    return rows.map((row) => row.id);
  }

  async removeCopies(projectId: string, versionIds: readonly string[]): Promise<void> {
    for (const id of versionIds) await this.files.removeInternal(projectId, `${VERSIONS}/${id}`);
  }

  /** A file in the artifacts folder, or undefined if it is gone or was swapped for a link. */
  #onDisk(owner: ArtifactOwner, path: string): Promise<Buffer | undefined> {
    return this.files
      .read(owner.projectId, path, artifactsPath(owner.sessionId))
      .catch((error: unknown) => {
        if (error instanceof ProjectFileMissingError) return undefined;
        throw error;
      });
  }

  /** A version's file written over: what it holds is the next version, and the old goes back. */
  async #keepChange(owner: ArtifactOwner, row: Row, content: Buffer): Promise<void> {
    if (row.sha256 === digest(content)) return;
    await this.#record(owner, row.file, content, true);
    await this.#putBack(owner.projectId, row);
  }

  /** A file named like a version but for case: its content is kept, under the version's name. */
  async #takeVariant(owner: ArtifactOwner, row: Row, path: string, content: Buffer) {
    if (row.sha256 !== digest(content)) await this.#record(owner, path, content, true);
    await this.files.remove(owner.projectId, path);
    // Where case is ignored, both names were one file.
    if (!(await this.files.has(owner.projectId, row.file))) {
      await this.#putBack(owner.projectId, row);
    }
  }

  async #record(
    owner: ArtifactOwner,
    path: string,
    content: Buffer,
    /** The content is already in the file at `path`. */
    onDisk = false,
  ): Promise<ArtifactVersion> {
    const rows = await this.#rows(owner);
    // Writing over `Report v2.pdf` changes Report.pdf, whose version it is.
    const name = rows.find((row) => sameName(row.file, path))?.path ?? path;
    const latest = newest(rows.filter((row) => row.path === name));
    const sha256 = digest(content);
    if (latest?.sha256 === sha256) {
      if (!(await this.files.has(owner.projectId, latest.file))) {
        await this.#putBack(owner.projectId, latest);
      }
      return toVersion(latest);
    }
    const version = (latest?.version ?? 0) + 1;
    const row: Row = {
      id: newId(),
      tenant_id: owner.tenantId,
      project_id: owner.projectId,
      session_id: owner.sessionId,
      path: name,
      file: latest ? await this.#freeName(owner.projectId, name, version, rows) : name,
      version,
      size: content.length,
      sha256,
      task_id: owner.taskId,
      created_at: this.clock.now(),
    };
    await this.files.putInternal(owner.projectId, `${VERSIONS}/${row.id}`, content);
    await transaction(this.db, (tx) => tx.db.insertInto('artifact_versions').values(row).execute());
    if (!(onDisk && row.file === path)) {
      await this.files.write(owner.projectId, row.file, content);
    }
    return toVersion(row);
  }

  /** `Report v2.pdf`, or `Report v2 (1).pdf` if a file of that name is there. */
  async #freeName(projectId: string, path: string, version: number, rows: readonly Row[]) {
    const extension = posix.extname(path);
    const stem = path.slice(0, path.length - extension.length);
    for (let copy = 0; ; copy++) {
      const name = `${stem} v${version}${copy === 0 ? '' : ` (${copy})`}${extension}`;
      const taken = rows.some((row) => sameName(row.file, name));
      if (!taken && !(await this.files.has(projectId, name))) return name;
    }
  }

  async #putBack(projectId: string, row: Row): Promise<void> {
    const { content } = await this.#copy(projectId, row.id);
    await this.files.write(projectId, row.file, content);
  }

  #copy(projectId: string, versionId: string, limits?: ReadLimits): Promise<FilePart> {
    return this.files.readInternal(projectId, `${VERSIONS}/${versionId}`, limits);
  }

  #rows(owner: ArtifactOwner): Promise<Row[]> {
    return this.db.kysely
      .selectFrom('artifact_versions')
      .selectAll()
      .where('tenant_id', '=', owner.tenantId)
      .where('session_id', '=', owner.sessionId)
      .execute();
  }

  /** `work`, if the chat is still where `owner` says: it may have moved or gone meanwhile. */
  #serial<T>(owner: ArtifactOwner, work: () => Promise<T>): Promise<T> {
    return this.exclusive(owner.sessionId, async () => {
      const chat = await this.db.kysely
        .selectFrom('sessions')
        .select('project_id')
        .where('tenant_id', '=', owner.tenantId)
        .where('id', '=', owner.sessionId)
        .executeTakeFirst();
      if (!chat) throw new ProjectError('Chat not found', 'not-found');
      if (chat.project_id !== owner.projectId) {
        throw new ProjectError('This chat was moved meanwhile. Try again.', 'conflict');
      }
      return work();
    });
  }
}

export function digest(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * macOS folders ignore case: `report.pdf` is the file `Report.pdf`. One artifact on every system,
 * as a chat made where they differ could not be moved to a Mac.
 */
function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function newest(rows: readonly Row[]): Row | undefined {
  return rows.reduce<Row | undefined>(
    (latest, row) => (latest && latest.version > row.version ? latest : row),
    undefined,
  );
}

function toVersion(row: Row): ArtifactVersion {
  return {
    id: row.id,
    path: row.path,
    file: row.file,
    version: Number(row.version),
    size: Number(row.size),
    taskId: row.task_id,
    createdAt: Number(row.created_at),
  };
}
