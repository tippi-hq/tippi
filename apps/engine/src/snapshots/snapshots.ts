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
/** Past this, a workspace's oldest snapshots go first. */
export const MAX_STORE_BYTES = 1024 * 1024 * 1024;
export const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
/** A trim frees space down to this share of the cap. */
const TRIM_TO = 0.8;
/** Past this share of the cap, a trim repacks at once instead of at the nightly cleanup. */
const REPACK_NOW = 2;
/** In a store: a trim ran and left its space for the nightly repack to free. */
const TRIMMED = 'tippi-trimmed';

/** Never kept: installed packages and caches, and tippi's own files. */
const EXCLUDE = ['.git', 'node_modules/', '.venv/', '__pycache__/', '.DS_Store', '/.tippi/'];
/** tippi's own folder in the workspace: its artifact versions are never a restore's to remove. */
const INTERNAL = '.tippi';
const REFS = 'refs/snapshots';
const OUTPUT_LIMIT = 256 * 1024 * 1024;

export class SnapshotError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SnapshotError';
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

const Message = z.object({
  label: z.string(),
  createdAt: z.number(),
  /** Files left out for their size: a restore leaves them be. */
  skipped: z.array(z.string()).default([]),
});

/**
 * Undo for workspace files (WS-11): a copy of the workspace before each change an agent makes,
 * kept as hidden git commits in tippi's data folder, so the user's own repositories and history
 * are never touched. Each file version is stored once, so a snapshot without changes costs
 * almost nothing. Ignored files (by the workspace's .gitignore files) aren't kept. Needs git on
 * the machine; without it there are no snapshots.
 */
export class Snapshots {
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly deps: {
      /** `$TIPPI_HOME/snapshots`: one store per workspace. */
      store: string;
      root: (workspaceId: string) => string;
      clock: Clock;
      /** The git to use, or undefined when there is none. */
      git: () => Promise<string | undefined>;
      /** A workspace's cap; MAX_STORE_BYTES unless a test sets a small one. */
      maxStoreBytes?: number;
    },
  ) {}

  /** Whether snapshots can be taken here. */
  async available(): Promise<boolean> {
    return (await this.deps.git()) !== undefined;
  }

  /**
   * Keep the workspace as it is now. Undefined when snapshots aren't available. Over the size cap,
   * the oldest go first, never `keep`.
   */
  take(workspaceId: string, label: string, keep?: string): Promise<Taken | undefined> {
    return this.#serial(workspaceId, async () => {
      const git = await this.#git(workspaceId);
      if (!git) return undefined;
      await this.#init(git);
      const { files, skipped } = await this.#files(git, '');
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

  /** Snapshots of a workspace, newest first. */
  list(workspaceId: string): Promise<Snapshot[]> {
    return this.#serial(workspaceId, async () => {
      const git = await this.#git(workspaceId);
      if (!git || !(await exists(git.store))) return [];
      return this.#list(git);
    });
  }

  /**
   * Put the workspace's files back as they were in a snapshot: everything, or only `paths`
   * (files or folders). Files made since are removed; ignored files are left alone. A snapshot
   * is taken first, so a restore can itself be undone.
   */
  async restore(
    workspaceId: string,
    id: string,
    paths: readonly string[] = [],
  ): Promise<{ restored: number; removed: number; before: string | undefined }> {
    const snapshot = (await this.list(workspaceId)).find((each) => each.id === id);
    if (!snapshot) throw new SnapshotError(`No snapshot ${id} in this workspace`);
    const before = await this.take(workspaceId, `restore_snapshot: ${id}`, id);
    return this.#serial(workspaceId, async () => {
      const git = await this.#git(workspaceId);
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
      const { files } = await this.#files(git, '');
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

  /** Bytes a workspace's snapshots use on disk. */
  async size(workspaceId: string): Promise<number> {
    const git = await this.#git(workspaceId);
    if (!git || !(await exists(git.store))) return 0;
    return this.#size(git);
  }

  /**
   * Delete snapshots older than 14 days and free their space; a workspace left with none has its
   * store removed. Project files are never touched.
   */
  async prune(workspaceId: string): Promise<void> {
    await this.#serial(workspaceId, async () => {
      const git = await this.#git(workspaceId);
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

  /** Bytes all workspaces' snapshots use on disk. A store that can't be read counts as none. */
  async totalSize(): Promise<number> {
    let total = 0;
    for (const workspaceId of await this.#stores()) {
      total += await this.size(workspaceId).catch((error: unknown) => {
        log.warn('snapshots.size_failed', { workspaceId, error: String(error) });
        return 0;
      });
    }
    return total;
  }

  /** Prune every workspace that has snapshots, opened lately or not. */
  async pruneAll(): Promise<void> {
    for (const workspaceId of await this.#stores()) {
      await this.prune(workspaceId).catch((error: unknown) =>
        log.warn('snapshots.prune_failed', { workspaceId, error: String(error) }),
      );
    }
  }

  /** Workspaces that have a snapshot store: not stray files such as Finder's `.DS_Store`. */
  async #stores(): Promise<string[]> {
    try {
      const entries = await readdir(this.deps.store, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  /** One operation at a time per workspace: they share its index. */
  #serial<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(workspaceId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.catch(() => undefined);
    this.#queues.set(workspaceId, settled);
    void settled.then(() => {
      if (this.#queues.get(workspaceId) === settled) this.#queues.delete(workspaceId);
    });
    return next;
  }

  async #git(workspaceId: string): Promise<Git | undefined> {
    const binary = await this.deps.git();
    if (!binary) return undefined;
    return new Git(binary, join(this.deps.store, workspaceId), this.deps.root(workspaceId));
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
    // Byte for byte: no line-ending, encoding or filter changes from the workspace's own
    // .gitattributes, which would come back different on restore.
    await writeFile(attributes, '* -text -ident -filter -working-tree-encoding\n');
  }

  /**
   * Files to keep, relative to the workspace. Git lists a repository inside the workspace as
   * one entry, so each one's files are listed on their own, under its own .gitignore files.
   */
  async #files(git: Git, prefix: string): Promise<{ files: string[]; skipped: string[] }> {
    // On the command line, so no .gitignore in the workspace can take them back with `!`.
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
        const inner = await this.#files(git, path);
        files.push(...inner.files);
        skipped.push(...inner.skipped);
        continue;
      }
      const info = await lstat(join(git.workTree, path)).catch(() => undefined);
      if (!info) continue;
      if (info.isFile() && info.size > MAX_FILE_BYTES) skipped.push(path);
      else files.push(path);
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

/** Git on one workspace's store, ignoring the user's own git settings. */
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
    // Not in the workspace, which the user may have deleted: GIT_WORK_TREE says where it is.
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
 * isn't sandboxed, so it never follows a link a command made to somewhere outside the workspace.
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
