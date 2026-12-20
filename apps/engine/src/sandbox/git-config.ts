import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';

/** Why git skips a config file. */
const UNREADABLE = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EISDIR', 'ELOOP']);
/** How deep git follows includes before giving up; deeper ones are left out here too. */
const INCLUDE_DEPTH = 3;

interface Setting {
  /** Lowercased, with any subsection: `core`, `includeif "gitdir:~/work/"`. */
  section: string;
  /** Lowercased. */
  name: string;
  value: string;
  /** The config file it is in, which relative paths in it are read from. */
  file: string;
}

/**
 * A config file's settings in order, with the files it includes read in their place, as git
 * reads them. Every `includeIf` counts: tippi can't tell when its condition holds.
 */
async function settings(file: string, home: string, depth = 0): Promise<Setting[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    // Not there, or not readable: git skips it too.
    if (error instanceof Error && 'code' in error && UNREADABLE.has(String(error.code))) return [];
    throw error;
  }
  const found: Setting[] = [];
  let section = '';
  for (const line of text.split('\n')) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header?.[1]) {
      section = header[1].trim().toLowerCase();
      continue;
    }
    const setting = /^\s*([A-Za-z][\w-]*)\s*=\s*(.*)$/.exec(line);
    const value = setting?.[2] && settingValue(setting[2]);
    if (!setting?.[1] || !value) continue;
    const name = setting[1].toLowerCase();
    found.push({ section, name, value, file });
    if (section.startsWith('include') && name === 'path' && depth < INCLUDE_DEPTH) {
      found.push(...(await settings(pathFrom(file, value, home), home, depth + 1)));
    }
  }
  return found;
}

/** A setting's value without its quotes, or the comment after it. */
function settingValue(raw: string): string {
  const text = raw.trim();
  if (!text.startsWith('"')) return (text.split(/[#;]/)[0] ?? '').trim();
  const end = text.indexOf('"', 1);
  return end === -1 ? text.slice(1) : text.slice(1, end);
}

const pathFrom = (file: string, value: string, home: string) =>
  value.startsWith('~/')
    ? join(home, value.slice(2))
    : isAbsolute(value)
      ? value
      : join(dirname(file), value);

/** The user's global config files, in the order git reads them: a later setting wins. */
const globalConfigs = (home: string) => [
  join(home, '.config', 'git', 'config'),
  join(home, '.gitconfig'),
];

/**
 * Files the user's global git config has git read besides itself: what it includes (often
 * `~/.gitconfig.local`) and its ignore and attributes files. Git stops at one it can't read, so
 * the sandbox has to allow them.
 */
export async function gitConfigFiles(home: string): Promise<string[]> {
  const found = new Set<string>();
  for (const config of globalConfigs(home)) {
    for (const { section, name, value, file } of await settings(config, home)) {
      const isInclude = section.startsWith('include') && name === 'path';
      const isFile = section === 'core' && (name === 'excludesfile' || name === 'attributesfile');
      if (isInclude || isFile) found.add(pathFrom(file, value, home));
    }
  }
  return [...found];
}

/**
 * The folder git sends a repository's hooks to (`core.hooksPath`, as husky sets), or undefined:
 * from its own config, else the user's global one, includes and all. Relative paths are from the
 * repository's top folder, as git reads them, wherever they are set.
 */
export async function hooksPath(repository: string, home: string): Promise<string | undefined> {
  const configs = [...globalConfigs(home), join(repository, '.git', 'config')];
  const value = await hooksPathSetting(configs, home);
  if (!value) return undefined;
  if (value.startsWith('~/')) return join(home, value.slice(2));
  return isAbsolute(value) ? value : join(repository, value);
}

/** The last `core.hooksPath` these config files set, as written. */
async function hooksPathSetting(configs: string[], home: string): Promise<string | undefined> {
  const all = (await Promise.all(configs.map((file) => settings(file, home)))).flat();
  return all.filter(({ section, name }) => section === 'core' && name === 'hookspath').at(-1)
    ?.value;
}

/**
 * Folders of scripts the user's git runs for a repository, by its config: `core.hooksPath`, and
 * with husky's layout (`.husky/_`, whose hooks call `.husky/<hook>`) the folder above it too.
 */
export async function hookFolders(repository: string, home: string): Promise<string[]> {
  return withHusky(await hooksPath(repository, home));
}

/**
 * The hooks folders the user's global config names for every repository by full path, wherever
 * that is. One given relative is each repository's own, found with it.
 */
export async function globalHookFolders(home: string): Promise<string[]> {
  const value = await hooksPathSetting(globalConfigs(home), home);
  if (!value) return [];
  if (value.startsWith('~/')) return withHusky(join(home, value.slice(2)));
  return isAbsolute(value) ? withHusky(value) : [];
}

const withHusky = (path: string | undefined) =>
  !path ? [] : basename(path) === '_' ? [path, dirname(path)] : [path];

/** The nearest repository above a folder, as git finds the one a folder is in. */
export async function enclosingRepository(folder: string): Promise<string | undefined> {
  for (let dir = dirname(folder); ; dir = dirname(dir)) {
    if (await isRepository(dir)) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/** Whether a folder is a repository's top: it has a `.git` folder, or a `.git` file (a worktree). */
export async function isRepository(dir: string): Promise<boolean> {
  return stat(join(dir, '.git')).then(
    () => true,
    (error: unknown) => {
      if (error instanceof Error && 'code' in error && UNREADABLE.has(String(error.code))) {
        return false;
      }
      throw error;
    },
  );
}
