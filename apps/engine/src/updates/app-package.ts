import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FeedFile } from '@tippi/protocol';
import { download, remove } from './feed.js';

/** Newer versions of the whole app, downloaded to `dir` for the app to replace itself with. */
export class AppPackages {
  constructor(readonly dir: string) {}

  /** Where the app is once it is downloaded and checked. One fetched before is used again. */
  async fetch(
    baseUrl: string,
    app: FeedFile,
    fetcher: typeof fetch,
    onProgress: (progress: number) => void,
  ): Promise<string> {
    const file = join(this.dir, app.path.split('/').at(-1) ?? '');
    if ((await hashOf(file)) === app.sha256) return file;
    // Any other is for an older release.
    await this.clear();
    await mkdir(this.dir, { recursive: true });
    const partial = `${file}.partial`;
    try {
      await download(baseUrl, app, partial, fetcher, onProgress);
      await rename(partial, file);
      return file;
    } catch (error) {
      await remove(partial);
      throw error;
    }
  }

  clear(): Promise<void> {
    return remove(this.dir);
  }
}

async function hashOf(file: string): Promise<string | undefined> {
  const hash = createHash('sha256');
  try {
    await pipeline(createReadStream(file), hash);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  return hash.digest('hex');
}
