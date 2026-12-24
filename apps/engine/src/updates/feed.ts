import { execFile } from 'node:child_process';
import { createHash, createPublicKey, type KeyObject, verify } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createZstdDecompress } from 'node:zlib';
import { type FeedFile, SignedManifest, UpdateManifest } from '@tippi/protocol';
import { z } from 'zod';
import { log } from '../log.js';
import { TAR } from '../platform.js';
import { untar } from '../untar.js';

/**
 * The public half of the engine update key (base64, raw Ed25519). The private half signs each
 * release's manifest in CI and is kept apart from Apple's and Sparkle's keys.
 */
export const UPDATE_KEY = '/sZz6CCWOcqx5nT6s+1Mx3iFlW5ST9W5OdSznYov8Wc=';

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function publicKey(raw: string): KeyObject {
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(raw, 'base64')]),
    format: 'der',
    type: 'spki',
  });
}

export class FeedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'FeedError';
  }
}

/** What this engine updates from. The Mac came first, so its releases have no name. */
export const SYSTEM =
  process.platform === 'darwin' ? undefined : `${process.platform}-${process.arch}`;

/**
 * Read the newest release for `system` on the stable channel, trusting it only if the update key
 * signed it for that system.
 */
export async function fetchManifest(
  baseUrl: string,
  key: KeyObject,
  fetcher: typeof fetch,
  system: string | undefined,
): Promise<UpdateManifest> {
  const latest = system ? `stable/${system}/latest.json` : 'stable/latest.json';
  const response = await fetcher(new URL(latest, withSlash(baseUrl)), {
    cache: 'no-store',
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new FeedError(`The update feed answered ${response.status}`);
  const signed = SignedManifest.safeParse(await response.json());
  if (!signed.success) throw new FeedError('The update feed is malformed', { cause: signed.error });
  const { payload, signature } = signed.data;
  if (!verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(signature, 'base64'))) {
    throw new FeedError('The update feed is not signed by tippi');
  }
  const manifest = UpdateManifest.safeParse(JSON.parse(payload));
  if (!manifest.success)
    throw new FeedError('The update manifest is malformed', { cause: manifest.error });
  if (manifest.data.system !== system) throw new FeedError('The update is for another system');
  return manifest.data;
}

/** What an engine folder says about itself, in `build.json`; the app reads it too. */
const BuildFile = z.object({
  build: z.number().int(),
  version: z.string(),
  minShellBuild: z.number().int(),
});

/** Marks an engine folder the app could not start, so it goes back to the one before. */
export const FAILED_MARKER = 'failed';

/**
 * Downloaded engines, one folder per build under `dir`: `<build>/` holds `engine/`, `web/`,
 * `roles/` and `build.json`, laid out like the app's own Resources.
 */
export class EngineFolders {
  constructor(readonly dir: string) {}

  /** Download, check and unpack a build. Only a complete, verified folder gets its final name. */
  async stage(
    baseUrl: string,
    manifest: UpdateManifest,
    fetcher: typeof fetch,
    onProgress: (progress: number) => void,
  ): Promise<void> {
    const target = join(this.dir, String(manifest.build));
    const partial = `${target}.partial`;
    await rm(partial, { recursive: true, force: true });
    await mkdir(partial, { recursive: true });
    try {
      const archive = join(partial, 'archive');
      await download(baseUrl, manifest.engine, archive, fetcher, onProgress);
      await unpack(archive, partial, manifest.engine.path.endsWith('.zst'));
      await rm(archive);
      const built = BuildFile.parse(
        JSON.parse(await readFile(join(partial, 'build.json'), 'utf8')),
      );
      if (built.build !== manifest.build)
        throw new FeedError('The engine archive is for another build');
      await rm(target, { recursive: true, force: true });
      await moveIntoPlace(partial, target);
    } catch (error) {
      await rm(partial, { recursive: true, force: true });
      throw error;
    }
  }

  /** Builds downloaded and complete, with whether the app failed to start each. */
  async list(): Promise<{ build: number; failed: boolean }[]> {
    const names = await this.#names();
    const builds = names.filter((name) => /^\d+$/.test(name)).map(Number);
    return Promise.all(
      builds.map(async (build) => ({
        build,
        failed: await access(join(this.dir, String(build), FAILED_MARKER)).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false;
            throw error;
          },
        ),
      })),
    );
  }

  /** Make room: keep the running build, newer ones and one older to go back to. */
  async prune(running: number): Promise<void> {
    const names = await this.#names();
    const older = names.filter((name) => /^\d+$/.test(name) && Number(name) < running).map(Number);
    const keep = Math.max(-1, ...older);
    for (const name of names) {
      const stale = name.endsWith('.partial') || (/^\d+$/.test(name) && Number(name) < keep);
      if (stale) await remove(join(this.dir, name));
    }
  }

  /** Forget a build, so it downloads again. */
  remove(build: number): Promise<void> {
    return remove(join(this.dir, String(build)));
  }

  async #names(): Promise<string[]> {
    return readdir(this.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
  }
}

/** Deletes old files. Windows may still use some: then they wait for the next time. */
export async function remove(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch (error) {
    log.warn('updates.not_removed', {
      code: error instanceof Error && 'code' in error ? String(error.code) : 'unknown',
    });
  }
}

async function unpack(archive: string, folder: string, zstd: boolean): Promise<void> {
  if (!zstd) {
    await promisify(execFile)(TAR, ['-xJf', archive, '-C', folder]);
    return;
  }
  // Decompressed here: Windows 10's tar and many a Linux system know neither xz nor zstd.
  await untar(['-C', folder], createReadStream(archive), createZstdDecompress());
}

/** Windows won't rename a folder while its antivirus still reads the new files. */
async function moveIntoPlace(from: string, to: string): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (process.platform !== 'win32' || tries === 10) throw error;
      await sleep(1000);
    }
  }
}

/** Fetch a file the manifest names. It is complete and the right one, or this fails. */
export async function download(
  baseUrl: string,
  { path, sha256, size }: FeedFile,
  file: string,
  fetcher: typeof fetch,
  onProgress: (progress: number) => void,
): Promise<void> {
  const url = new URL(path, withSlash(baseUrl));
  const response = await fetcher(url, { signal: AbortSignal.timeout(30 * 60_000) });
  if (!response.ok || !response.body)
    throw new FeedError(`The update download answered ${response.status}`);
  const hash = createHash('sha256');
  let received = 0;
  let reported = 0;
  const counted = Readable.fromWeb(response.body).on('data', (chunk: Buffer) => {
    hash.update(chunk);
    received += chunk.length;
    if (received > size) counted.destroy(new FeedError('The update download is too large'));
    // Every 1%, so a fast link doesn't flood the UI.
    const progress = received / size;
    if (progress - reported >= 0.01) {
      reported = progress;
      onProgress(progress);
    }
  });
  await pipeline(counted, createWriteStream(file));
  if (received !== size || hash.digest('hex') !== sha256) {
    throw new FeedError('The update download does not match its manifest');
  }
}

function withSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}
