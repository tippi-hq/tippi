import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  link,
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
import { homedir } from 'node:os';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { type ArtifactVersion, type ProjectEntry, ProjectPath } from '@tippi/protocol';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import {
  enclosingRepository,
  globalHookFolders,
  hookFolders,
  isRepository,
} from '../sandbox/git-config.js';
import { projectDir, sessionPath } from './paths.js';
import { ProjectError } from './project-error.js';

/** Files outside the project, or engine bookkeeping, are never served or written. */
export class ProjectPathError extends Error {
  constructor(path: string, why = 'Not a path inside the project') {
    super(`${why}: ${path}`);
    this.name = 'ProjectPathError';
  }
}

export class ProjectFileMissingError extends Error {
  constructor(path: string) {
    super(`No such file: ${path}`);
    this.name = 'ProjectFileMissingError';
  }
}

const ARTIFACTS = 'artifacts/';
/** How many files of one name `create` keeps in a folder. */
const MAX_COPIES = 1000;
/** Engine bookkeeping inside the project: artifact versions. Read-only in the sandbox. */
const INTERNAL = '.tippi';
const VERSIONS = `${INTERNAL}/versions`;

/**
 * Project files (WS-2, WS-8), in the same folder sandboxed commands work in. Writes under
 * `artifacts/` keep every version, so outputs have a history.
 */
export class ProjectFiles {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    /** The folder project folders live in (`~/tippi`). */
    private readonly projects: string,
  ) {}

  root(projectId: string): string {
    return projectDir(this.projects, projectId);
  }

  /** Absolute path for a project path. Throws for anything that escapes the project. */
  resolve(projectId: string, path: string, options: { internal?: boolean } = {}): string {
    const parsed = ProjectPath.safeParse(path);
    if (!parsed.success) throw new ProjectPathError(path);
    if (!options.internal && (path === INTERNAL || path.startsWith(`${INTERNAL}/`))) {
      throw new ProjectPathError(path);
    }
    const root = this.root(projectId);
    const full = resolve(root, path);
    if (full !== root && !full.startsWith(root + sep)) throw new ProjectPathError(path);
    return full;
  }

  /**
   * `resolve`, and the file it really names is in the project too: its real path. Sandboxed
   * commands can make symlinks, and the engine's own reads and writes must not follow one out of
   * the project.
   */
  async #real(
    projectId: string,
    path: string,
    options: { internal?: boolean; write?: boolean } = {},
  ) {
    const full = this.resolve(projectId, path, options);
    const root = this.root(projectId);
    await mkdir(root, { recursive: true });
    return realUnder(root, full, path, {
      internal: options.internal ?? false,
      write: options.write ?? false,
    });
  }

  /** `#real` for a folder the project added, by a path relative to it. */
  async #inFolder(folder: string, path: string, write = false): Promise<string> {
    if (!ProjectPath.safeParse(path).success) throw new ProjectPathError(path);
    const full = resolve(folder, path);
    if (full !== folder && !full.startsWith(folder + sep)) throw new ProjectPathError(path);
    return realUnder(folder, full, path, { internal: true, write });
  }

  /** List a folder inside a folder the project added. */
  async listIn(folder: string, path = ''): Promise<ProjectEntry[]> {
    return listDir(await this.#inFolder(folder, path), await realpath(folder), false);
  }

  /** Read a file inside a folder the project added. */
  async readIn(folder: string, path: string): Promise<Buffer> {
    try {
      return await readNoFollow(await this.#inFolder(folder, path));
    } catch (error) {
      if (isMissing(error)) throw new ProjectFileMissingError(path);
      throw error;
    }
  }

  /** Write a file inside a folder the project added. No versions are kept there. */
  async writeIn(folder: string, path: string, content: Buffer): Promise<{ size: number }> {
    const full = await this.#inFolder(folder, path, true);
    await mkdir(dirname(full), { recursive: true });
    await replaceFile(full, content, path);
    return { size: content.length };
  }

  /** A folder in the project, made if missing: where a command starts. */
  async folder(projectId: string, path: string): Promise<string> {
    const full = await this.#real(projectId, path);
    await mkdir(full, { recursive: true });
    return full;
  }

  async list(projectId: string, path = ''): Promise<ProjectEntry[]> {
    const dir = await this.#real(projectId, path);
    return listDir(dir, await realpath(this.root(projectId)), path === '');
  }

  /**
   * With `within`, a folder in the project, the file must really be in that folder, which must
   * really be where it says: no link leads in or out.
   */
  async read(projectId: string, path: string, within?: string): Promise<Buffer> {
    try {
      const full = await this.#real(projectId, path);
      if (within !== undefined && !(await this.#holds(projectId, within, full))) {
        throw new ProjectPathError(path, `Not a file in ${within}`);
      }
      return await readNoFollow(full);
    } catch (error) {
      if (isMissing(error)) throw new ProjectFileMissingError(path);
      throw error;
    }
  }

  /**
   * Where a file really is on disk, for the Mac app to open it with its default app. A symlink
   * is never the answer: the app would follow it wherever it points.
   */
  async location(projectId: string, path: string): Promise<string> {
    const full = await this.#real(projectId, path);
    const info = await lstat(full).catch((error: unknown) => {
      if (isMissing(error)) throw new ProjectFileMissingError(path);
      throw error;
    });
    if (!info.isFile()) throw new ProjectFileMissingError(path);
    return full;
  }

  async #holds(projectId: string, folder: string, full: string): Promise<boolean> {
    const real = await this.#real(projectId, folder);
    const where = relative(await realpath(this.root(projectId)), real)
      .split(sep)
      .join('/');
    return where === folder && full.startsWith(real + sep);
  }

  /** Write a file. Under `artifacts/`, the new content becomes the next version. */
  async write(
    tenantId: string,
    projectId: string,
    path: string,
    content: Buffer,
    taskId: string | null = null,
  ): Promise<{ path: string; size: number; version: number | null }> {
    const full = await this.#real(projectId, path, { write: true });
    await mkdir(dirname(full), { recursive: true });
    await replaceFile(full, content, path);
    if (!path.startsWith(ARTIFACTS)) return { path, size: content.length, version: null };
    const version = await this.#recordVersion(tenantId, projectId, path, content, taskId);
    return { path, size: content.length, version };
  }

  /**
   * Write a new file, never over one that is there: `nov.pdf` is kept as `nov (1).pdf`, then
   * `nov (2).pdf`, if those are taken. Returns the path it was kept at.
   */
  async create(projectId: string, path: string, content: Buffer): Promise<string> {
    // The folder, not the file: a link already at the name is a name taken, never followed.
    const folder = await this.#real(projectId, posix.dirname(path), { write: true });
    // Every name tried is in this folder: none goes where git runs scripts from.
    if (await isGitHook(join(folder, posix.basename(path)))) {
      throw new ProjectPathError(
        path,
        'Git runs the files in this folder, so tippi doesn’t write them',
      );
    }
    await mkdir(folder, { recursive: true });
    const temp = join(folder, `.tippi-${newId()}.tmp`);
    await writeFile(temp, content, { flag: 'wx' });
    try {
      const extension = posix.extname(path);
      const stem = posix.basename(path, extension);
      for (let copy = 0; copy < MAX_COPIES; copy++) {
        const name = copy === 0 ? `${stem}${extension}` : `${stem} (${copy})${extension}`;
        // The folder may have been swapped for a symlink since it was checked.
        if ((await realpath(folder)) !== folder) throw new ProjectPathError(path);
        // A link fails if the name is taken, so two uploads at once never get the same one.
        const taken = await link(temp, join(folder, name)).then(
          () => false,
          (error: unknown) => {
            if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return true;
            throw error;
          },
        );
        if (!taken) return posix.join(posix.dirname(path), name);
      }
      throw new ProjectError(`Too many files named ${posix.basename(path)} here`, 'conflict');
    } finally {
      await rm(temp, { force: true });
    }
  }

  /** Delete a file or folder. A symlink is removed itself, never what it points to. */
  async remove(projectId: string, path: string): Promise<void> {
    if (path === '') throw new ProjectPathError(path);
    this.resolve(projectId, path);
    const parent = posix.dirname(path);
    const folder = await this.#real(projectId, parent === '.' ? '' : parent);
    await rm(join(folder, posix.basename(path)), { recursive: true, force: true });
  }

  /**
   * Move a chat's files to another project: its own folder, and each artifact its tasks wrote,
   * with every version. An artifact another chat wrote too, or one the other project already
   * has, would be left behind and its links broken: the move is refused, naming it. The caller
   * moves the database rows in `tx`, and calls `undo` if that fails; `paths` are the artifacts
   * moved.
   */
  async moveChat(
    tx: Tx,
    tenantId: string,
    from: string,
    to: string,
    sessionId: string,
    taskIds: readonly string[],
  ): Promise<{ paths: string[]; undo: () => Promise<void> }> {
    const rows = await tx.db
      .selectFrom('artifact_versions')
      .select(['id', 'path', 'task_id', 'project_id'])
      .where('tenant_id', '=', tenantId)
      .where('project_id', 'in', [from, to])
      .execute();
    const ours = new Set(taskIds);
    const isOurs = (row: (typeof rows)[number]) => row.task_id !== null && ours.has(row.task_id);
    const paths = [
      ...new Set(
        rows.filter((row) => row.project_id === from && isOurs(row)).map((row) => row.path),
      ),
    ];
    for (const path of paths) {
      const versions = rows.filter((row) => row.project_id === from && row.path === path);
      if (!versions.every(isOurs)) {
        throw new ProjectError(
          `${path} was also written in another chat, so this chat can’t move without it.`,
          'conflict',
        );
      }
      if (
        rows.some((row) => row.project_id === to && row.path === path) ||
        (await exists(await this.#real(to, path)))
      ) {
        throw new ProjectError(
          `The other project already has ${path}, so this chat can’t move there.`,
          'conflict',
        );
      }
    }
    const done: { path: string; internal: boolean }[] = [];
    const move = async (path: string, internal = false) => {
      if (await this.#move(from, to, path, { internal })) done.push({ path, internal });
    };
    const undo = async () => {
      for (const { path, internal } of done.reverse()) {
        await this.#move(to, from, path, { internal });
      }
    };
    try {
      await move(sessionPath(sessionId));
      for (const path of paths) {
        await move(path);
        const versions = rows.filter((row) => row.project_id === from && row.path === path);
        for (const version of versions) await move(`${VERSIONS}/${version.id}`, true);
      }
    } catch (error) {
      await undo();
      throw error;
    }
    return { paths, undo };
  }

  /** Delete the project's folder and everything in it. */
  async removeProject(projectId: string): Promise<void> {
    await rm(this.root(projectId), { recursive: true, force: true });
  }

  /** Rename a file or folder, if it is there, to the same path in another project. */
  async #move(
    from: string,
    to: string,
    path: string,
    options: { internal?: boolean } = {},
  ): Promise<boolean> {
    const source = await this.#real(from, path, options);
    const target = await this.#real(to, path, options);
    if (!(await exists(source))) return false;
    // Never over what is there: it would be lost, or the file moved left behind.
    if (await exists(target)) {
      throw new ProjectError(`The other project already has ${path}.`, 'conflict');
    }
    await mkdir(dirname(target), { recursive: true });
    await rename(source, target);
    return true;
  }

  async versions(tenantId: string, projectId: string, path: string): Promise<ArtifactVersion[]> {
    const rows = await this.db.kysely
      .selectFrom('artifact_versions')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', projectId)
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

  async readVersion(tenantId: string, projectId: string, versionId: string): Promise<Buffer> {
    const row = await this.db.kysely
      .selectFrom('artifact_versions')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('project_id', '=', projectId)
      .where('id', '=', versionId)
      .executeTakeFirst();
    if (!row) throw new ProjectFileMissingError(versionId);
    return readNoFollow(await this.#real(projectId, `${VERSIONS}/${row.id}`, { internal: true }));
  }

  async #recordVersion(
    tenantId: string,
    projectId: string,
    path: string,
    content: Buffer,
    taskId: string | null,
  ): Promise<number> {
    const sha256 = createHash('sha256').update(content).digest('hex');
    const id = newId();
    const copy = await this.#real(projectId, `${VERSIONS}/${id}`, { internal: true });
    await mkdir(dirname(copy), { recursive: true });
    await writeFile(copy, content, { flag: 'wx' });
    return transaction(this.db, async (tx) => {
      const latest = await tx.db
        .selectFrom('artifact_versions')
        .select(['version', 'sha256'])
        .where('project_id', '=', projectId)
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
          project_id: projectId,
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

/**
 * The real path of `full`, which must be inside `root` too. Sandboxed commands can make
 * symlinks, and the engine's own reads and writes must not follow one out of `root`.
 */
async function realUnder(
  root: string,
  full: string,
  path: string,
  rules: { internal: boolean; write: boolean },
): Promise<string> {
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
        throw new ProjectPathError(path);
      continue;
    }
    if (real !== realRoot && !real.startsWith(realRoot + sep)) {
      throw new ProjectPathError(path);
    }
    // The real path from here on, so nothing renamed into a symlink later is followed.
    const result = join(real, relative(at, full));
    const inside = relative(realRoot, result).split(sep);
    if (!rules.internal && inside[0] === INTERNAL) throw new ProjectPathError(path);
    // git runs a repository's hooks and config outside the sandbox, so nothing is written there.
    // macOS folders ignore case, so `.GIT` is the same folder.
    if (rules.write && inside.some((part) => part.toLowerCase() === '.git')) {
      throw new ProjectPathError(path, 'Files in a .git folder can’t be written; run git instead');
    }
    if (rules.write && (await isGitHook(result))) {
      throw new ProjectPathError(
        path,
        'Git runs the files in this folder, so tippi doesn’t write them',
      );
    }
    return result;
  }
}

/**
 * Whether `file` is in a folder whose scripts git runs: the hooks folder of the repository it is
 * in, however far above, or the one the user's global config names for every repository.
 */
async function isGitHook(file: string): Promise<boolean> {
  const home = homedir();
  const repository = (await isRepository(dirname(file)))
    ? dirname(file)
    : await enclosingRepository(dirname(file));
  const folders = [
    ...(await globalHookFolders(home)),
    ...(repository ? await hookFolders(repository, home) : []),
  ];
  return folders.some((folder) => file.startsWith(folder + sep));
}

/** A folder's entries, folders first, by paths relative to `root`. */
async function listDir(dir: string, root: string, hideInternal: boolean): Promise<ProjectEntry[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const entries = await Promise.all(
    names
      .filter((name) => !(hideInternal && name === INTERNAL))
      .map(async (name) => {
        // A link to nowhere, common in the user's own folders, is listed as itself.
        const info = await stat(join(dir, name)).catch((error: unknown) => {
          if (!isMissing(error)) throw error;
          return lstat(join(dir, name));
        });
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
 * Background processes keep running in the project, so a checked path's last part can turn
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
    if ((await realpath(folder)) !== folder) throw new ProjectPathError(path);
    await rename(temp, full);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    (error: unknown) => {
      if (isMissing(error)) return false;
      throw error;
    },
  );
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
