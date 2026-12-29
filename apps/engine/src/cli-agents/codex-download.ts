import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { log } from '../log.js';
import { TAR } from '../platform.js';
import type { InstallDownload } from './install-progress.js';

const run = promisify(execFile);

/** A Codex CLI build to download: the npm tarball and the lockfile's hash of it. */
export interface CodexRelease {
  version: string;
  url: string;
  integrity: string;
  /** How big the tarball is. */
  bytes: number;
  /** Where the binary sits inside the unpacked tarball. */
  binary: readonly string[];
}

/** A test keeps it in step with pnpm-lock.yaml. */
export const WINDOWS_CODEX: CodexRelease = {
  version: '0.177.4',
  url: 'https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-win32-x64.tgz',
  integrity:
    'sha512-DYswDG//5F6E1/a5g16ymZV5lx5/zdhiY0tIMGqj2mYOD2/LO3/ymubqjP/HFdMfYv3Lx30mYrz8Fx/YscL+dg==',
  bytes: 165_918_406,
  binary: ['vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'],
};

/** Codex in tippi's own folder, for Windows, where we don't run OpenAI's installer yet. */
export class CodexDownload {
  /** Where the binary is, once downloaded. */
  readonly path: string;

  constructor(
    private readonly dir: string,
    private readonly release: CodexRelease = WINDOWS_CODEX,
  ) {
    this.path = join(dir, release.version, ...release.binary);
  }

  /** The tarball while it downloads. */
  get inProgress(): InstallDownload {
    return { folder: this.dir, pattern: '.download-*/codex.tgz', bytes: this.release.bytes };
  }

  /** Downloads and unpacks it, over one that is there. Not to be run twice at once. */
  async run(fetchUrl: typeof fetch, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await mkdir(this.dir, { recursive: true });
    const work = await mkdtemp(join(this.dir, '.download-'));
    try {
      const archive = join(work, 'codex.tgz');
      await this.#save(archive, fetchUrl, signal);
      // The hash matched the lockfile's, so the archive is the one we pinned.
      await run(TAR, ['-xzf', archive, '-C', work], { signal });
      const target = join(this.dir, this.release.version);
      await rm(target, { recursive: true, force: true });
      await rename(join(work, 'package'), target);
    } finally {
      await this.#removeAllBut(this.release.version);
    }
  }

  async #save(archive: string, fetchUrl: typeof fetch, signal: AbortSignal): Promise<void> {
    const response = await fetchUrl(this.release.url, { signal });
    if (!response.ok || !response.body) throw new Error(`The server answered ${response.status}`);
    const hash = createHash('sha512');
    await pipeline(
      Readable.fromWeb(response.body),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(archive),
      { signal },
    );
    if (`sha512-${hash.digest('base64')}` !== this.release.integrity) {
      throw new Error('The file was damaged on the way');
    }
  }

  /**
   * Older versions, and what this or an earlier download left. Windows keeps a program that runs,
   * so that goes first: one still in use stays whole, for a later download to remove.
   */
  async #removeAllBut(version: string): Promise<void> {
    for (const name of await readdir(this.dir)) {
      if (name === version) continue;
      const folder = join(this.dir, name);
      try {
        await rm(join(folder, ...this.release.binary), { force: true });
        await rm(folder, { recursive: true, force: true });
      } catch (error) {
        log.error('codex.not_removed', error, { name });
      }
    }
  }
}
