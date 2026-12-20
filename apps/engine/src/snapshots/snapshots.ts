import { execFile } from 'node:child_process';
import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import { newId } from '../ids.js';
import { log } from '../log.js';

const run = promisify(execFile);

/** Files bigger than this aren't kept; the agent is told which. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
/** Past this, a project's oldest snapshots go first. */
export const MAX_STORE_BYTES = 1024 * 1024 * 1024;
/**
 * A folder holding more than this to keep isn't kept at all: listing it before every command
 * would be slow, as a whole `~/code` added to a project would be.
 */
export const MAX_FILES = 100_000;
export const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
/** A trim frees space down to this share of the cap. */
const TRIM_TO = 0.8;
/** Past this share of the cap, a trim repacks at once instead of at the nightly cleanup. */
const REPACK_NOW = 2;
/** In a store: a trim ran and left its space for the nightly repack to free. */
const TRIMMED = 'tippi-trimmed';

/** Never kept: installed packages and caches, and tippi's own files. */
const EXCLUDE = ['.git', 'node_modules/', '.venv/', '__pycache__/', '.DS_Store', '/.tippi/'];
/** tippi's own folder in the project: its artifact versions are never a restore's to remove. */
const INTERNAL = '.tippi';
const REFS = 'refs/snapshots';
const OUTPUT_LIMIT = 256 * 1024 * 1024;

export class SnapshotError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SnapshotError';
  }
}

/** A folder too big to keep: more files than MAX_FILES, or more bytes than its store's cap. */
export class TooBigToKeep extends SnapshotError {
  constructor(readonly folder: string) {
    super(`${folder} is too big to keep for undo`);
    this.name = 'TooBigToKeep';
  }
}

export interface Snapshot {
  id: string;
  /** What was about to happen, e.g. `run_command: npm test`. */
  label: string;
  createdAt: number;
  skipped: string[];
}

export interface Taken {
  id: string;
  /** Files left out for being over 100 MB. */
  skipped: string[];
}

/** A snapshot of a project's folder, or of a folder it added (`folder`, its absolute path). */
export interface ProjectSnapshot extends Snapshot {
  folder: string | null;
}

const Message = z.object({
  label: z.string(),
  createdAt: z.number(),
  /** Files left out for their size: a restore leaves them be. */
  skipped: z.array(z.string()).default([]),
});

/**
 * Undo for project files (WS-11): a copy of the project before each change an agent makes,
 * kept as hidden git commits in tippi's data folder, so the user's own repositories and history
 * are never touched. Each file version is stored once, so a snapshot without changes costs
 * almost nothing. Ignored files (by the project's .gitignore files) aren't kept. Needs git on
 * the machine; without it there are no snapshots. Each store is keyed by a project's ID, or by
 * the ID of a folder a project added (TP-280), and works the same.
 */
export class Snapshots {
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly deps: {
      /** `$TIPPI_HOME/snapshots`: one store per project and per added folder. */
      store: string;
      /** The folder a store keeps, or undefined while it can't be reached. */
      root: (key: string) => Promise<string | undefined>;
      /** Whether the project or added folder a store keeps still exists in tippi. */
      known: (key: string) => Promise<boolean>;
      /** The folders a project added that are still there, by ID. */
      folders: (projectId: string) => Promise<{ id: string; path: string }[]>;
      clock: Clock;
      /** The git to use, or undefined when there is none. */
      git: () => Promise<string | undefined>;
      /** A project's cap; MAX_STORE_BYTES unless a test sets a small one. */
      maxStoreBytes?: number;
    },
  ) {}

  /** Whether snapshots can be taken here. */
  async available(): Promise<boolean> {
    return (await this.deps.git()) !== undefined;
  }

  /**
   * Keep the project as it is now. Undefined when snapshots aren't available. Over the size cap,
   * the oldest go first, never `keep`. Throws TooBigToKeep for a folder one snapshot would fill.
   */
  take(projectId: string, label: string, keep?: string): Promise<Taken | undefined> {
    return this.#serial(projectId, async () => {
      const git = await this.#git(projectId);
      if (!git) return undefined;
      await this.#init(git);
      const { files, skipped } = await this.#files(git, '', { files: 0, bytes: 0 });
      await this.#stage(git, files);
      const tree = (await git.run(['write-tree'])).trim();
      const latest = (await this.#list(git))[0];
      if (latest && (await git.run(['rev-parse', `${REFS}/${latest.id}^{tree}`])).trim() === tree) {
        return { id: latest.id, skipped };
      }
      const id = newId();
      const message = JSON.stringify({ label, createdAt: this.deps.clock.now(), skipped });
      const commit = (await git.run(['commit-tree', tree, '-m', message])).trim();
      await git.run(['update-ref', `${REFS}/${id}`, commit]);
      const size = await this.#size(git);
      // A trim leaves its space to free at the nightly repack: until then, size stays high.
      const trimmed = await exists(join(git.store, TRIMMED));
      if (size > this.#cap * (trimmed ? REPACK_NOW : 1)) await this.#trim(git, [id, keep]);
      return { id, skipped };
    });
  }

  /**
   * Keep the project and every folder it added as they are now. Returns the files left out for
   * their size: relative to the project, or absolute in an added folder.
   */
  async takeProject(projectId: string, label: string): Promise<string[]> {
    const stores: { key: string; under?: string }[] = [
      { key: projectId },
      ...(await this.deps.folders(projectId)).map((folder) => ({
        key: folder.id,
        under: folder.path,
      })),
    ];
    const skipped: string[] = [];
    // One that can't be kept, too big or failing as on a stale lock, doesn't stop the rest: the
    // agent is told Undo doesn't cover it.
    for (const { key, under } of stores) {
      try {
        const taken = await this.take(key, label);
        skipped.push(...(taken?.skipped ?? []).map((path) => (under ? join(under, path) : path)));
      } catch (error) {
        if (error instanceof TooBigToKeep) {
          skipped.push(error.folder);
          continue;
        }
        log.warn('snapshots.take_failed', { key, error: String(error) });
        skipped.push(under ?? (await this.deps.root(key)) ?? key);
      }
    }
    return skipped;
  }

  /** Snapshots of a project and of the folders it added, newest first. */
  async listProject(projectId: string): Promise<ProjectSnapshot[]> {
    const own = (await this.list(projectId)).map((snapshot) => ({ ...snapshot, folder: null }));
    const added = await Promise.all(
      (await this.deps.folders(projectId)).map(async (folder) =>
        (await this.list(folder.id)).map((snapshot) => ({ ...snapshot, folder: folder.path })),
      ),
    );
    return [...own, ...added.flat()].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Restore a snapshot of the project, or of a folder it added, whichever holds `id`. */
  async restoreProject(
    projectId: string,
    id: string,
    paths: readonly string[] = [],
  ): Promise<{
    restored: number;
    removed: number;
    before: string | undefined;
    folder: string | null;
  }> {
    for (const folder of await this.deps.folders(projectId)) {
      if ((await this.list(folder.id)).some((snapshot) => snapshot.id === id)) {
        return { ...(await this.restore(folder.id, id, paths)), folder: folder.path };
      }
    }
    return { ...(await this.restore(projectId, id, paths)), folder: null };
  }

  /** Delete the stores of these keys, with every snapshot in them. */
  async forget(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      await this.#serial(key, () =>
        rm(join(this.deps.store, key), { recursive: true, force: true }),
      );
    }
  }

  /** Snapshots of a project, newest first. */
  list(projectId: string): Promise<Snapshot[]> {
    return this.#serial(projectId, async () => {
      const git = await this.#git(projectId);
      if (!git || !(await exists(git.store))) return [];
      return this.#list(git);
    });
  }

  /**
   * Put the project's files back as they were in a snapshot: everything, or only `paths`
   * (files or folders). Files made since are removed; ignored files are left alone. A snapshot
   * is taken first, so a restore can itself be undone.
   */
  async restore(
    projectId: string,
    id: string,
    paths: readonly string[] = [],
  ): Promise<{ restored: number; removed: number; before: string | undefined }> {
    const snapshot = (await this.list(projectId)).find((each) => each.id === id);
    if (!snapshot) throw new SnapshotError(`No snapshot ${id} in this project`);
    // A folder grown too big to keep still goes back; only the restore can't be undone.
    const before = await this.take(projectId, `restore_snapshot: ${id}`, id).catch(
      (error: unknown) => {
        if (error instanceof TooBigToKeep) return undefined;
        throw error;
      },
    );
    return this.#serial(projectId, async () => {
      const git = await this.#git(projectId);
      if (!git) throw new SnapshotError('Snapshots need git, which isn’t installed.');
      await clearLocks(git.store);
      const within = (path: string) =>
        paths.length === 0 ||
        paths.some((each) => path === each || path.startsWith(`${each.replace(/\/$/, '')}/`));
      const target = join(git.store, 'restore-index');
      const at = { GIT_INDEX_FILE: target };
      await rm(target, { force: true });
      await git.run(['read-tree', `${REFS}/${id}`], at);
      const wanted = (await git.run(['ls-files', '-z'], at)).split('\0').filter(Boolean);
      const keep = new Set(wanted.filter(within));
      // The snapshot's files first: then its own .gitignore files say what it left out, which
      // stays. Every other file it doesn't have was made, or renamed, since.
      if (keep.size > 0) {
        await git.run(['checkout-index', '-f', '-z', '--stdin'], at, [...keep].join('\0'));
      }
      const { files } = await this.#files(git, '', undefined);
      const extra = files.filter(
        (path) =>
          within(path) &&
          !keep.has(path) &&
          !snapshot.skipped.includes(path) &&
          !path.startsWith(`${INTERNAL}/`),
      );
      for (const path of extra) await removeInside(git.workTree, path);
      await rm(target, { force: true });
      return { restored: keep.size, removed: extra.length, before: before?.id };
    });
  }

  /** Bytes a project's snapshots use on disk. */
  async size(projectId: string): Promise<number> {
    const git = await this.#git(projectId);
    if (!git || !(await exists(git.store))) return 0;
    return this.#size(git);
  }

  /**
   * Delete snapshots older than 14 days and free their space; a project left with none has its
   * store removed. Project files are never touched.
   */
  async prune(projectId: string): Promise<void> {
    await this.#serial(projectId, async () => {
      // The project or added folder it kept is gone: so are its snapshots.
      if (!(await this.deps.known(projectId))) {
        await rm(join(this.deps.store, projectId), { recursive: true, force: true });
        return;
      }
      // An added folder on a drive that isn't plugged in keeps its snapshots until it's back.
      if ((await this.deps.root(projectId)) === undefined) return;
      const git = await this.#git(projectId);
      if (!git || !(await exists(git.store))) return;
      await clearLocks(git.store);
      const cutoff = this.deps.clock.now() - RETENTION_MS;
      const snapshots = await this.#list(git);
      const old = snapshots.filter((snapshot) => snapshot.createdAt < cutoff);
      if (old.length === snapshots.length) {
        await rm(git.store, { recursive: true, force: true });
        return;
      }
      // Snapshots a trim deleted since the last cleanup left their space to free, too.
      if (old.length === 0 && (await this.#size(git)) <= this.#cap) return;
      for (const snapshot of old) await git.run(['update-ref', '-d', `${REFS}/${snapshot.id}`]);
      await git.run(['gc', '--prune=now', '--quiet']);
      await rm(join(git.store, TRIMMED), { force: true });
    });
  }

  /** Bytes all projects' snapshots use on disk. A store that can't be read counts as none. */
  async totalSize(): Promise<number> {
    let total = 0;
    for (const projectId of await this.#stores()) {
      total += await this.size(projectId).catch((error: unknown) => {
        log.warn('snapshots.size_failed', { projectId, error: String(error) });
        return 0;
      });
    }
    return total;
  }

  /** Prune every project that has snapshots, opened lately or not. */
  async pruneAll(): Promise<void> {
    for (const projectId of await this.#stores()) {
      await this.prune(projectId).catch((error: unknown) =>
        log.warn('snapshots.prune_failed', { projectId, error: String(error) }),
      );
    }
  }

  /** Projects that have a snapshot store: not stray files such as Finder's `.DS_Store`. */
  async #stores(): Promise<string[]> {
    try {
      const entries = await readdir(this.deps.store, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  /** One operation at a time per project: they share its index. */
  #serial<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(projectId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.catch(() => undefined);
    this.#queues.set(projectId, settled);
    void settled.then(() => {
      if (this.#queues.get(projectId) === settled) this.#queues.delete(projectId);
    });
    return next;
  }

  async #git(projectId: string): Promise<Git | undefined> {
    const binary = await this.deps.git();
    const root = binary && (await this.deps.root(projectId));
    if (!binary || !root) return undefined;
    return new Git(binary, join(this.deps.store, projectId), root);
  }

  /** Set up the store, finishing a setup cut short: the attributes file is written last. */
  async #init(git: Git): Promise<void> {
    await mkdir(git.workTree, { recursive: true });
    await clearLocks(git.store);
    const attributes = join(git.store, 'info', 'attributes');
    if (await exists(attributes)) return;
    await mkdir(join(git.store, 'info'), { recursive: true });
    await git.run(['init', '--bare', '--quiet'], { GIT_WORK_TREE: '' });
    await git.run(['config', 'gc.auto', '0']);
    await writeFile(join(git.store, 'info', 'exclude'), `${EXCLUDE.join('\n')}\n`);
    // Byte for byte: no line-ending, encoding or filter changes from the project's own
    // .gitattributes, which would come back different on restore.
    await writeFile(attributes, '* -text -ident -filter -working-tree-encoding\n');
  }

  /**
   * Files to keep, relative to the project. Git lists a repository inside the project as
   * one entry, so each one's files are listed on their own, under its own .gitignore files.
   * With `kept`, they are counted, and a folder too big to keep is given up on at once.
   */
  async #files(
    git: Git,
    prefix: string,
    kept: { files: number; bytes: number } | undefined,
  ): Promise<{ files: string[]; skipped: string[] }> {
    // On the command line, so no .gitignore in the project can take them back with `!`.
    const excludes = EXCLUDE.map((pattern) => `--exclude=${pattern}`);
    const listing = await git.run(
      ['ls-files', '-z', '--others', '--exclude-standard', ...excludes],
      { GIT_INDEX_FILE: join(git.store, 'list-index'), GIT_WORK_TREE: join(git.workTree, prefix) },
    );
    const files: string[] = [];
    const skipped: string[] = [];
    for (const entry of listing.split('\0').filter(Boolean)) {
      const path = prefix + entry;
      if (path.endsWith('/')) {
        const inner = await this.#files(git, path, kept);
        files.push(...inner.files);
        skipped.push(...inner.skipped);
        continue;
      }
      const info = await lstat(join(git.workTree, path)).catch(() => undefined);
      if (!info) continue;
      if (info.isFile() && info.size > MAX_FILE_BYTES) {
        skipped.push(path);
        continue;
      }
      files.push(path);
      if (!kept) continue;
      // Counted across nested repositories too.
      kept.files += 1;
      kept.bytes += info.size;
      if (kept.files > MAX_FILES || kept.bytes > this.#cap) throw new TooBigToKeep(git.workTree);
    }
    return { files, skipped };
  }

  /** Make the index match `files`, hashing only what is new or changed since the last time. */
  async #stage(git: Git, files: readonly string[]): Promise<void> {
    const indexed = new Set((await git.run(['ls-files', '-z'])).split('\0').filter(Boolean));
    const wanted = new Set(files);
    const gone = [...indexed].filter((path) => !wanted.has(path));
    const changed = (await git.run(['diff-files', '--name-only', '-z']))
      .split('\0')
      .filter((path) => path && wanted.has(path));
    const added = files.filter((path) => !indexed.has(path));
    if (gone.length > 0) {
      await git.run(['update-index', '--force-remove', '-z', '--stdin'], {}, gone.join('\0'));
    }
    const update = [...new Set([...added, ...changed])];
    if (update.length > 0) {
      await git.run(['update-index', '--add', '--remove', '-z', '--stdin'], {}, update.join('\0'));
    }
  }

  async #list(git: Git): Promise<Snapshot[]> {
    const output = await git.run([
      'for-each-ref',
      '--sort=-refname',
      '--format=%(refname:lstrip=2)%00%(contents:subject)',
      REFS,
    ]);
    return output
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        const [id, subject] = line.split('\0');
        if (!id || !subject) return [];
        try {
          return [{ id, ...Message.parse(JSON.parse(subject)) }];
        } catch {
          log.warn('snapshots.unreadable', { id });
          return [];
        }
      });
  }

  /** Delete the oldest snapshots, never `keep`, until the store is under its cap. */
  get #cap(): number {
    return this.deps.maxStoreBytes ?? MAX_STORE_BYTES;
  }

  /**
   * Delete the oldest snapshots until the rest fit in most of the cap. Freeing their space takes
   * a repack, which is slow and this runs before a command: the nightly cleanup does it, unless
   * the store is far over. The room left over spares the next few snapshots a trim.
   */
  async #trim(git: Git, keep: readonly (string | undefined)[]): Promise<void> {
    const oldest = (await this.#list(git))
      .reverse()
      .filter((snapshot) => !keep.includes(snapshot.id));
    // A quarter at a time: each check walks the whole store.
    while (oldest.length > 0 && (await this.#kept(git)) > this.#cap * TRIM_TO) {
      for (const snapshot of oldest.splice(0, Math.ceil(oldest.length / 4))) {
        await git.run(['update-ref', '-d', `${REFS}/${snapshot.id}`]);
      }
    }
    if ((await this.#size(git)) > this.#cap * REPACK_NOW) {
      await git.run(['gc', '--prune=now', '--quiet']);
      await rm(join(git.store, TRIMMED), { force: true });
    } else {
      await writeFile(join(git.store, TRIMMED), '');
    }
  }

  /** Bytes on disk of what the remaining snapshots reach, without repacking. */
  async #kept(git: Git): Promise<number> {
    const objects = (await git.run(['rev-list', '--objects', '--all']))
      .split('\n')
      .map((line) => line.split(' ')[0])
      .filter(Boolean);
    if (objects.length === 0) return 0;
    const sizes = await git.run(
      ['cat-file', '--batch-check=%(objectsize:disk)'],
      {},
      `${objects.join('\n')}\n`,
    );
    return sizes
      .split('\n')
      .filter(Boolean)
      .reduce((total, size) => total + Number(size), 0);
  }

  async #size(git: Git): Promise<number> {
    const counts = new Map(
      (await git.run(['count-objects', '-v']))
        .split('\n')
        .map((line) => line.split(': ') as [string, string]),
    );
    return (Number(counts.get('size') ?? 0) + Number(counts.get('size-pack') ?? 0)) * 1024;
  }
}

/** Git on one project's store, ignoring the user's own git settings. */
class Git {
  constructor(
    private readonly binary: string,
    readonly store: string,
    readonly workTree: string,
  ) {}

  /** Runs git; an empty value in `env` leaves that variable out. */
  async run(args: string[], env: Record<string, string> = {}, input?: string): Promise<string> {
    const vars = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_DIR: this.store,
      GIT_WORK_TREE: this.workTree,
      GIT_INDEX_FILE: join(this.store, 'snapshot-index'),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      XDG_CONFIG_HOME: this.store,
      HOME: this.store,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'tippi',
      GIT_AUTHOR_EMAIL: 'snapshots@tippi.invalid',
      GIT_COMMITTER_NAME: 'tippi',
      GIT_COMMITTER_EMAIL: 'snapshots@tippi.invalid',
      ...env,
    };
    // Not in the project, which the user may have deleted: GIT_WORK_TREE says where it is.
    const child = run(this.binary, args, {
      cwd: this.store,
      maxBuffer: OUTPUT_LIMIT,
      env: Object.fromEntries(Object.entries(vars).filter(([, value]) => value !== '')),
    });
    // git may exit before reading all its input; that is its failure, not an uncaught EPIPE.
    let inputError: Error | undefined;
    child.child.stdin?.on('error', (error) => {
      inputError = error;
    });
    if (input !== undefined) child.child.stdin?.end(input);
    let stdout: string;
    try {
      stdout = (await child).stdout;
    } catch (error) {
      throw new SnapshotError(`git ${args[0]} failed`, { cause: error });
    }
    if (inputError) throw new SnapshotError(`git ${args[0]} failed`, { cause: inputError });
    return stdout;
  }
}

/**
 * Lock files a git stopped mid-run (a crash, a power loss) left behind, which would fail every
 * later operation. Operations on a store run one at a time, so none is in use.
 */
async function clearLocks(store: string): Promise<void> {
  const top = ['snapshot-index', 'list-index', 'restore-index', 'packed-refs', 'HEAD', 'config'];
  const refs = await readdir(join(store, REFS)).catch(() => []);
  await Promise.all(
    [
      ...top.map((name) => join(store, `${name}.lock`)),
      ...refs.filter((name) => name.endsWith('.lock')).map((name) => join(store, REFS, name)),
    ].map((path) => rm(path, { force: true })),
  );
}

async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => undefined)) !== undefined;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/**
 * Remove a file the snapshot doesn't have, unless a folder on its way is a symlink: the engine
 * isn't sandboxed, so it never follows a link a command made to somewhere outside the project.
 * git's own checkout checks the same.
 */
async function removeInside(root: string, path: string): Promise<void> {
  const parts = path.split('/');
  for (let depth = 1; depth < parts.length; depth += 1) {
    const folder = await lstat(join(root, ...parts.slice(0, depth))).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (!folder?.isDirectory()) return;
  }
  await rm(join(root, path), { force: true });
}
