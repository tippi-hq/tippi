import { constants, createReadStream } from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readlink,
  realpath,
  stat,
} from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

/** macOS's O_NOFOLLOW_ANY: the open fails if any part of the path is a link. */
const NO_LINKS = 0x20000000;

/**
 * Open a file through no link anywhere in its path. The engine isn't sandboxed, so a path checked
 * to be in a project mustn't be swapped for a link before it is opened. `path` is a real path.
 */
async function openReal(path: string, flags: number): Promise<FileHandle> {
  if (process.platform === 'win32') {
    const folder = dirname(path);
    // Asked first too, so nothing is even made in the wrong folder unless it is swapped right now.
    if ((await realpath(folder)) !== folder) throw new Error('The folder was swapped for a link');
    const file = await open(path, flags, 0o644);
    try {
      if (await isAt(file, path)) return file;
      throw new Error('The folder was swapped for a link');
    } catch (error) {
      await file.close();
      throw error;
    }
  }
  if (process.platform === 'darwin') return open(path, flags | NO_LINKS, 0o644);
  // Linux has no such flag in Node. It opens the folder, asks which one it got, and goes on from
  // that very folder, whatever is at its path by then.
  const folder = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const held = `/proc/self/fd/${folder.fd}`;
    if ((await readlink(held)) !== dirname(path))
      throw new Error('The folder was swapped for a link');
    return await open(join(held, basename(path)), flags | constants.O_NOFOLLOW, 0o644);
  } finally {
    await folder.close();
  }
}

/**
 * Whether an open file is the one at its path. Windows can't say how a file was reached, and a link
 * may be swapped in and out between two questions, so they are asked often enough to catch that.
 */
async function isAt(file: FileHandle, path: string): Promise<boolean> {
  const { ino, dev } = await file.stat({ bigint: true });
  for (let times = 0; times < 20; times++) {
    if ((await realpath(path)) !== path) return false;
    const there = await stat(path, { bigint: true });
    if (there.ino !== ino || there.dev !== dev) return false;
  }
  return true;
}

/** A file name a site suggested, kept to a plain name in the Downloads folder. */
export function safeName(suggested: string): string {
  // Control characters, and the separators a name can't hold.
  const name = [...basename(suggested)]
    .map((char) => (char.charCodeAt(0) < 32 || '/\\:'.includes(char) ? '_' : char))
    .join('')
    .trim();
  return name && name !== '.' && name !== '..' ? name : 'download';
}

/**
 * Copy a finished download into `folder`, a real path, under the site's name, or `name (2)` and
 * so on when that is taken. Each name is claimed by creating it, through no link anywhere in the
 * path, so the file can't land outside the folder. Returns the name it got.
 */
export async function saveDownload(
  folder: string,
  suggested: string,
  source: string,
): Promise<string> {
  const name = safeName(suggested);
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${stem} (${n})${extension}`;
    const file = await claim(join(folder, candidate));
    if (!file) continue;
    await pipeline(createReadStream(source), file.createWriteStream());
    return candidate;
  }
}

/**
 * Copy a file to upload, a real path already checked to be in the project's folders, into a new
 * folder in `into`, which only the engine can write. It is read through no link, so a file
 * swapped for one since it was checked isn't what the page gets. Returns the copy's path.
 */
export async function copyForUpload(source: string, into: string): Promise<string> {
  await mkdir(into, { recursive: true });
  const target = join(await mkdtemp(join(into, 'upload-')), basename(source));
  const from = await openReal(source, constants.O_RDONLY);
  const to = await open(target, 'wx');
  await pipeline(from.createReadStream(), to.createWriteStream());
  return target;
}

async function claim(path: string): Promise<FileHandle | undefined> {
  // Windows makes the file a link leads to, even when asked to make only a new one.
  if (process.platform === 'win32' && (await isLink(path))) return undefined;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
  try {
    return await openReal(path, flags);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return undefined;
    throw error;
  }
}

async function isLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}
