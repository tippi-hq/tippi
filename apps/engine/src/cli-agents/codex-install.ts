import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, constants, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { CodexStatus } from '@tippi/protocol';
import { COMPUTER, TAR } from '../platform.js';
import { which } from './cli-agents.js';

/** A Codex CLI build to download: the npm tarball and the lockfile's hash of it. */
export interface CodexRelease {
  version: string;
  url: string;
  integrity: string;
  /** Where the binary sits inside the unpacked tarball. */
  binary: readonly string[];
}

/** The version codex-acp is made for. A test keeps it, and each hash, in step with pnpm-lock.yaml. */
export const CODEX_VERSION = '0.177.4';

/** Each system tippi runs on: OpenAI's name for it, the binary there and the tarball's hash. */
export const CODEX_BUILDS: Record<string, { target: string; binary: string; integrity: string }> = {
  'darwin-arm64': {
    target: 'aarch64-apple-darwin',
    binary: 'codex',
    integrity:
      'sha512-3oTLmYi96o82dAFaxdxj0k1csY1Jw4if54aIrYUB1rE5UWNPv/mLzCQW9R4HjsVkuAOn4PUltYc41IJMDBh/9Q==',
  },
  'linux-x64': {
    target: 'x86_64-unknown-linux-musl',
    binary: 'codex',
    integrity:
      'sha512-DRvCCqRt4krDATyxcEYVHHniCshGkSlDOAyZXp0APe1y9F3ZFlDnNKZSnGVtQVUPhjR/h5t4GeT8jCp/kUnfFw==',
  },
  'linux-arm64': {
    target: 'aarch64-unknown-linux-musl',
    binary: 'codex',
    integrity:
      'sha512-vjnkpPe0ZsQRgJSin3gjQ7pxkwXwjNKl6JCVna1aATurelz76ezktRGvjhkZY+T8GK/bGsjFiBgVAtOXt1nM1Q==',
  },
  'win32-x64': {
    target: 'x86_64-pc-windows-msvc',
    binary: 'codex.exe',
    integrity:
      'sha512-DYswDG//5F6E1/a5g16ymZV5lx5/zdhiY0tIMGqj2mYOD2/LO3/ymubqjP/HFdMfYv3Lx30mYrz8Fx/YscL+dg==',
  },
};

/** The build for this machine, if tippi has one to download. */
export function codexRelease(system = `${process.platform}-${process.arch}`): CodexRelease | null {
  const build = CODEX_BUILDS[system];
  if (!build) return null;
  return {
    version: CODEX_VERSION,
    url: `https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_VERSION}-${system}.tgz`,
    integrity: build.integrity,
    binary: ['vendor', build.target, 'bin', build.binary],
  };
}

export class CodexDownloadError extends Error {
  constructor(reason: string, options?: { cause?: unknown }) {
    super(`Couldn’t download Codex: ${reason}`, options);
    this.name = 'CodexDownloadError';
  }
}

export interface DownloadProgress {
  receivedBytes: number;
  totalBytes: number | null;
}

const run = promisify(execFile);

/**
 * Finds the Codex CLI, or downloads it once into `dir`. Codex is 350 MB, so the app doesn't
 * ship it: most people who use Codex already have it, and the rest download it on first use.
 */
export class CodexInstall {
  #download: Promise<string> | undefined;
  #progress: DownloadProgress = { receivedBytes: 0, totalBytes: null };
  #listeners = new Set<(progress: DownloadProgress) => void>();
  #failure: string | undefined;

  constructor(
    private readonly dir: string,
    private readonly release: CodexRelease | null = codexRelease(),
    private readonly fetchUrl: typeof fetch = fetch,
  ) {}

  async status(): Promise<CodexStatus> {
    if (this.#download) return { state: 'downloading', ...this.#progress };
    if (await this.#installed()) return { state: 'ready' };
    if (this.#failure) return { state: 'failed', error: this.#failure };
    return { state: 'missing' };
  }

  /**
   * Starts the download in the background if Codex isn't here, and says where it stands. A
   * failed download is reported by `status`, so this never rejects.
   */
  async prepare(): Promise<CodexStatus> {
    if (!this.#download) {
      if (await this.#installed()) return { state: 'ready' };
      this.#join().catch(() => undefined);
    }
    return this.status();
  }

  /** The Codex binary to run, downloaded first if needed. */
  async path(onProgress?: (progress: DownloadProgress) => void): Promise<string> {
    if (!this.#download) {
      const installed = await this.#installed();
      if (installed) return installed;
    }
    return this.#join(onProgress);
  }

  /** One download serves every caller. It starts before the first await, so `status` sees it. */
  async #join(onProgress?: (progress: DownloadProgress) => void): Promise<string> {
    if (onProgress) this.#listeners.add(onProgress);
    try {
      this.#download ??= this.#fetch().finally(() => {
        this.#download = undefined;
      });
      return await this.#download;
    } finally {
      if (onProgress) this.#listeners.delete(onProgress);
    }
  }

  async #installed(): Promise<string | undefined> {
    const own = await which('codex');
    if (own && (await isAtLeast(own, CODEX_VERSION))) return own;
    if (!this.release) return undefined;
    const downloaded = join(this.dir, this.release.version, ...this.release.binary);
    try {
      await access(downloaded, constants.X_OK);
      return downloaded;
    } catch {
      return undefined;
    }
  }

  async #fetch(): Promise<string> {
    const { release } = this;
    this.#failure = undefined;
    this.#progress = { receivedBytes: 0, totalBytes: null };
    await mkdir(this.dir, { recursive: true });
    const work = await mkdtemp(join(this.dir, '.download-'));
    try {
      if (!release) {
        throw new CodexDownloadError(`OpenAI has no build for this ${COMPUTER} that tippi can use`);
      }
      const archive = join(work, 'codex.tgz');
      await this.#save(release, archive);
      // The hash matched the lockfile's, so the archive is the one we pinned.
      await run(TAR, ['-xzf', archive, '-C', work]);
      const target = join(this.dir, release.version);
      await rm(target, { recursive: true, force: true });
      await rename(join(work, 'package'), target);
      await this.#removeAllBut([release.version, basename(work)]);
      return join(target, ...release.binary);
    } catch (error) {
      const failure =
        error instanceof CodexDownloadError
          ? error
          : new CodexDownloadError('check your internet connection and try again', {
              cause: error,
            });
      this.#failure = failure.message;
      throw failure;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  async #save(release: CodexRelease, archive: string): Promise<void> {
    const response = await this.fetchUrl(release.url);
    if (!response.ok || !response.body) {
      throw new CodexDownloadError(`the server answered ${response.status}`);
    }
    const length = Number(response.headers.get('content-length'));
    this.#progress.totalBytes = length > 0 ? length : null;
    const hash = createHash('sha512');
    const progress = this.#progress;
    const listeners = this.#listeners;
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          hash.update(chunk);
          progress.receivedBytes += chunk.length;
          for (const listener of listeners) listener({ ...progress });
          done(null, chunk);
        },
      }),
      createWriteStream(archive),
    );
    if (`sha512-${hash.digest('base64')}` !== release.integrity) {
      throw new CodexDownloadError('the file was damaged on the way. Try again');
    }
  }

  /** Older versions, pinned by earlier engines, and downloads cut short are 350 MB each. */
  async #removeAllBut(keep: readonly string[]): Promise<void> {
    for (const entry of await readdir(this.dir)) {
      if (!keep.includes(entry)) await rm(join(this.dir, entry), { recursive: true, force: true });
    }
  }
}

/** Whether `codex --version` is at least `minimum`. Older ones may not speak codex-acp's protocol. */
async function isAtLeast(codex: string, minimum: string): Promise<boolean> {
  try {
    const { stdout } = await run(codex, ['--version'], { timeout: 5_000 });
    const found = /(\d+)\.(\d+)\.(\d+)/.exec(stdout);
    if (!found) return false;
    const have = found.slice(1).map(Number);
    const want = minimum.split('.').map(Number);
    for (let index = 0; index < 3; index++) {
      const difference = (have[index] ?? 0) - (want[index] ?? 0);
      if (difference !== 0) return difference > 0;
    }
    return true;
  } catch {
    // It didn't run: a broken install is the same as none.
    return false;
  }
}
