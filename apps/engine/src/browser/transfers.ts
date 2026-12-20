import { constants, createReadStream } from 'node:fs';
import { type FileHandle, mkdir, mkdtemp, open } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * macOS's O_NOFOLLOW_ANY: the open fails if any part of the path is a link. The engine isn't
 * sandboxed, so a path checked to be in a project mustn't be swapped for a link before it is
 * opened. The browser runs only on the Mac.
 */
const NO_LINKS = process.platform === 'darwin' ? 0x20000000 : 0;

/** A file name a site suggested, kept to a plain name in the Downloads folder. */
export function safeName(suggested: string): string {
  // Control characters, and the separators a name can't hold on macOS.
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
  const from = await open(source, constants.O_RDONLY | NO_LINKS);
  const to = await open(target, 'wx');
  await pipeline(from.createReadStream(), to.createWriteStream());
  return target;
}

async function claim(path: string): Promise<FileHandle | undefined> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_LINKS;
  try {
    return await open(path, flags, 0o644);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return undefined;
    throw error;
  }
}
