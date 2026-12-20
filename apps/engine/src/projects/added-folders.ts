import { readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { Db } from '../db/database.js';
import { gitConfigFiles } from '../sandbox/git-config.js';
import { PROTECTED_HOME } from '../sandbox/policy.js';
import { isMissing } from './files.js';
import { ProjectError } from './project-error.js';

/** What an added folder must stay clear of. */
export interface FolderRules {
  home: string;
  /** tippi's data folder. */
  tippiHome: string;
  /** Where project folders live (`~/tippi`). */
  projectsRoot: string;
  /**
   * Folders whose contents run or are read outside the sandbox: the system's (`SYSTEM_FOLDERS`)
   * and those on the user's PATH, which every shell runs from.
   */
  runsFrom: () => Promise<string[]>;
}

/**
 * The system's folders: what is in them runs outside the sandbox, such as the git snapshots use
 * and tippi.app itself.
 */
export const SYSTEM_FOLDERS = [
  '/Applications',
  '/Library',
  '/System',
  '/usr',
  '/opt',
  '/bin',
  '/sbin',
  '/etc',
  '/var',
  '/tmp',
  '/private',
  '/cores',
  '/nix',
];
/** What the user's apps keep in the home folder, such as editors' extensions. */
const HOME_APPS = ['Library', 'Applications'];

const inside = (path: string, folder: string) =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/**
 * The real path of a folder a project should work in, or why it can't. It must already exist,
 * and can't be the home folder or hold it, nor touch tippi's folders, secrets or logins: the
 * project's sandbox can write everywhere in it.
 */
export async function checkAddedFolder(path: string, rules: FolderRules): Promise<string> {
  const given =
    path === '~' ? rules.home : path.startsWith('~/') ? join(rules.home, path.slice(2)) : path;
  if (!isAbsolute(given)) {
    throw new ProjectError('Give the folder’s full path, such as ~/code/site', 'invalid');
  }
  const real = await realpath(given).catch((error: unknown) => {
    if (isMissing(error)) throw new ProjectError(`There is no folder at ${path}`, 'invalid');
    if (isDenied(error)) {
      throw new ProjectError(
        `tippi isn’t allowed to open ${path}. Allow it in System Settings › Privacy & Security, then add it again.`,
        'invalid',
      );
    }
    throw error;
  });
  if (!(await stat(real)).isDirectory()) {
    throw new ProjectError(`${path} is a file, not a folder`, 'invalid');
  }
  const home = await realOrSame(rules.home);
  if (inside(home, real)) {
    throw new ProjectError(
      'Your home folder, or a folder that holds it, can’t be added. Add a folder inside it.',
      'invalid',
    );
  }
  const kept = await Promise.all(
    [
      rules.tippiHome,
      rules.projectsRoot,
      ...[...PROTECTED_HOME, ...HOME_APPS].map((name) => join(home, name)),
      // Where the shell's and git's settings really are: often links into a dotfiles folder.
      ...(await dotEntries(home)),
      ...(await gitConfigFiles(home)),
    ].map(realOrSame),
  );
  if (kept.some((folder) => inside(real, folder) || inside(folder, real))) {
    throw new ProjectError(
      `${path} holds tippi’s own files, your apps’ or shell’s settings, or your keys and logins, so it can’t be added`,
      'invalid',
    );
  }
  // Dot folders in the home folder hold what apps and shells load and run outside the sandbox:
  // editors' extensions (~/.vscode), shell startup files (~/.zsh), language tools' settings.
  const [top = ''] = relative(home, real).split(sep);
  if (top.startsWith('.') && top !== '..') {
    throw new ProjectError(
      `${path} holds settings your apps or shell run, so it can’t be added`,
      'invalid',
    );
  }
  const runs = await Promise.all((await rules.runsFrom()).filter(isAbsolute).map(realOrSame));
  if (runs.some((folder) => inside(real, folder) || inside(folder, real))) {
    throw new ProjectError(
      `${path} holds system files or programs your shell runs, so it can’t be added`,
      'invalid',
    );
  }
  return real;
}

/**
 * A project's added folders that are still there as they were added. One moved away or swapped
 * for a link is left out until the user adds it again.
 */
export async function addedFolders(
  db: Db,
  projectId: string,
): Promise<{ id: string; path: string }[]> {
  const rows = await db.kysely
    .selectFrom('project_folders')
    .select(['id', 'path'])
    .where('project_id', '=', projectId)
    .orderBy('created_at')
    .execute();
  const present = await Promise.all(
    rows.map(async (row) => ((await isThere(row.path)) ? row : undefined)),
  );
  return present.filter((row) => row !== undefined);
}

/** One added folder's path, by its ID, if it is still there. */
export async function addedFolder(db: Db, id: string): Promise<string | undefined> {
  const row = await db.kysely
    .selectFrom('project_folders')
    .select('path')
    .where('id', '=', id)
    .executeTakeFirst();
  return row && (await isThere(row.path)) ? row.path : undefined;
}

/** Whether a snapshot store's key is still a project or one of its added folders. */
export async function snapshotKept(db: Db, key: string): Promise<boolean> {
  const [project, folder] = await Promise.all([
    db.kysely.selectFrom('projects').select('id').where('id', '=', key).executeTakeFirst(),
    db.kysely.selectFrom('project_folders').select('id').where('id', '=', key).executeTakeFirst(),
  ]);
  return project !== undefined || folder !== undefined;
}

/**
 * The folder is where it was, and is still a folder: its real path hasn't changed. One the engine
 * may not open, as macOS allows each folder separately, counts as gone: it can't be worked in.
 */
async function isThere(path: string): Promise<boolean> {
  try {
    return (await realpath(path)) === path && (await stat(path)).isDirectory();
  } catch (error) {
    if (isMissing(error) || isDenied(error)) return false;
    throw error;
  }
}

const isDenied = (error: unknown) =>
  error instanceof Error && 'code' in error && (error.code === 'EPERM' || error.code === 'EACCES');

/** The added folder an absolute path is in, if any. */
export function folderHolding(folders: readonly string[], path: string): string | undefined {
  return folders.find((folder) => inside(path, folder));
}

/** The files and folders in the home folder whose names start with a dot, such as `.zshrc`. */
async function dotEntries(home: string): Promise<string[]> {
  const names = await readdir(home).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  return names.filter((name) => name.startsWith('.')).map((name) => join(home, name));
}

async function realOrSame(path: string): Promise<string> {
  return realpath(path).catch((error: unknown) => {
    if (isMissing(error)) return path;
    throw error;
  });
}
