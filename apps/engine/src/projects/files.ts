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
import { type ProjectEntry, ProjectPath } from '@tippi/protocol';
import type { Tx } from '../db/transaction.js';
import { newId } from '../ids.js';
import {
  enclosingRepository,
  globalHookFolders,
  hookFolders,
  isRepository,
} from '../sandbox/git-config.js';
import { type ByteRange, byteRange } from './byte-range.js';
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

export class ProjectFileTooLargeError extends Error {
  constructor() {
    super('This file is too large to open here');
    this.name = 'ProjectFileTooLargeError';
  }
}

/** What of a file to read: `range` is a request's header of that name. */
export interface ReadLimits {
  range?: string | undefined;
  /** Of a range, this much is read. A whole file that is larger is refused. */
  maxBytes?: number | undefined;
}

/** A file, or the part of it that was asked for. */
export interface FilePart {
  content: Buffer;
  /** Of the whole file. */
  size: number;
  range?: ByteRange | undefined;
}

/** How many files of one name `create` keeps in a folder. */
const MAX_COPIES = 1000;
/** Engine bookkeeping inside the project: artifact versions. Read-only in the sandbox. */
const INTERNAL = '.tippi';
export interface WalkedFile {
  path: string;
  size: number;
  modifiedAt: number;
}

export const VERSIONS = `${INTERNAL}/versions`;
/** Folders `walk` leaves out: installed packages, not anyone's results. */
const NOT_WALKED = ['node_modules', '__pycache__'];

/**
 * Project files (WS-2, WS-8), in the same folder sandboxed commands work in. `Artifacts` keeps
 * the versions of those made for the user.
 */
export class ProjectFiles {
  constructor(
    /** The folder project folders live in (`~/tippi`). */
    private readonly projects: string,
  ) {}

  root(projectId: string): string {
    return projectDir(this.projects, projectId);
  }

  /** Absolute path for a project path. Throws for anything that escapes the project. */
  resolve(projectId: string, path: string, options: { internal?: boolean } = {}): string {
    if (!ProjectPath.safeParse(path).success || misreadOnWindows(path))
      throw new ProjectPathError(path);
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
    if (!ProjectPath.safeParse(path).success || misreadOnWindows(path)) {
      throw new ProjectPathError(path);
    }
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
      return (await readNoFollow(await this.#inFolder(folder, path))).content;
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
    return (await this.readPart(projectId, path, {}, within)).content;
  }

  async readPart(
    projectId: string,
    path: string,
    limits: ReadLimits,
    within?: string,
  ): Promise<FilePart> {
    try {
      const full = await this.#real(projectId, path);
      if (within !== undefined && !(await this.#holds(projectId, within, full))) {
        throw new ProjectPathError(path, `Not a file in ${within}`);
      }
      return await readNoFollow(full, limits);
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

  /** Where in the project a write to `path` lands, past any links on its way. */
  async destination(projectId: string, path: string): Promise<string> {
    return this.#within(projectId, await this.#real(projectId, path, { write: true }));
  }

  async #within(projectId: string, real: string): Promise<string> {
    return relative(await realpath(this.root(projectId)), real)
      .split(sep)
      .join('/');
  }

  async #holds(projectId: string, folder: string, full: string): Promise<boolean> {
    const real = await this.#real(projectId, folder);
    return (await this.#within(projectId, real)) === folder && full.startsWith(real + sep);
  }

  async write(projectId: string, path: string, content: Buffer): Promise<{ size: number }> {
    const full = await this.#real(projectId, path, { write: true });
    await mkdir(dirname(full), { recursive: true });
    await replaceFile(full, content, path);
    return { size: content.length };
  }

  /** Whether anything, a link included, has this name. */
  async has(projectId: string, path: string): Promise<boolean> {
    const folder = await this.#real(projectId, posix.dirname(path));
    return exists(join(folder, posix.basename(path)));
  }

  /**
   * Every plain file under a folder in the project, by name. Links, hidden files and installed
   * packages are left out, and a folder that is itself a link counts as empty.
   */
  async walk(projectId: string, path: string): Promise<WalkedFile[]> {
    const real = await this.#real(projectId, path);
    if (real !== join(await realpath(this.root(projectId)), path)) return [];
    const entries = await readdir(real, { withFileTypes: true }).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const found: WalkedFile[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const at = `${path}/${entry.name}`;
      if (entry.name.startsWith('.') || NOT_WALKED.includes(entry.name)) continue;
      if (entry.isDirectory()) found.push(...(await this.walk(projectId, at)));
      if (!entry.isFile()) continue;
      const info = await lstat(join(real, entry.name)).catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      if (info) found.push({ path: at, size: info.size, modifiedAt: info.mtimeMs });
    }
    return found;
  }

  /** The engine's own files in the project, such as its copies of artifact versions. */
  async readInternal(projectId: string, path: string, limits: ReadLimits = {}): Promise<FilePart> {
    return readNoFollow(await this.#real(projectId, path, { internal: true }), limits);
  }

  async putInternal(projectId: string, path: string, content: Buffer): Promise<void> {
    const full = await this.#real(projectId, path, { internal: true });
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, { flag: 'wx' });
  }

  async removeInternal(projectId: string, path: string): Promise<void> {
    await rm(await this.#real(projectId, path, { internal: true }), { force: true });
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
   * Move a chat's files to another project: its own folder, artifacts included, and the engine's
   * copy of each version. The caller moves the database rows in `tx`, and calls `undo` if that
   * fails.
   */
  async moveChat(
    tx: Tx,
    tenantId: string,
    from: string,
    to: string,
    sessionId: string,
  ): Promise<{ undo: () => Promise<void> }> {
    const versions = await tx.db
      .selectFrom('artifact_versions')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .execute();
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
      for (const { id } of versions) await move(`${VERSIONS}/${id}`, true);
    } catch (error) {
      await undo();
      throw error;
    }
    return { undo };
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
}

/**
 * Whether Windows would read `path` as another file than it names: `:` opens a stream or another
 * drive, and dots and spaces that end a name are dropped, so `.git.` could reach `.git`.
 */
function misreadOnWindows(path: string): boolean {
  if (process.platform !== 'win32') return false;
  return /[:\\]/.test(path) || path.split('/').some((name) => /[. ]$/.test(name));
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

/** Windows has no such flag: there, a link swapped in after the check is still followed. */
const NO_FOLLOW = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;

/**
 * Background processes keep running in the project, so a checked path's last part can turn
 * into a symlink before the engine opens it: reads refuse one.
 */
async function readNoFollow(full: string, limits: ReadLimits = {}): Promise<FilePart> {
  const { range: header, maxBytes = Infinity } = limits;
  const file = await open(full, constants.O_RDONLY | NO_FOLLOW);
  try {
    const { size } = await file.stat();
    const asked = byteRange(header, size);
    if (!asked) {
      if (size > maxBytes) throw new ProjectFileTooLargeError();
      return { content: await file.readFile(), size };
    }
    const range = { start: asked.start, end: Math.min(asked.end, asked.start + maxBytes - 1) };
    const part = Buffer.alloc(range.end - range.start + 1);
    const { bytesRead } = await file.read(part, 0, part.length, range.start);
    // It got shorter since it was measured.
    if (bytesRead < part.length) throw new ProjectFileMissingError(full);
    return { content: part, size, range };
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
