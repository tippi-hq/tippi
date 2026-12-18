import { execFile } from 'node:child_process';
import { createHash, createPublicKey, type KeyObject, verify } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { SignedManifest, UpdateManifest } from '@tippi/protocol';
import { z } from 'zod';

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

/** Read the stable channel's manifest, trusting it only if the update key signed it. */
export async function fetchManifest(
  baseUrl: string,
  key: KeyObject,
  fetcher: typeof fetch,
): Promise<UpdateManifest> {
  const response = await fetcher(new URL('stable/latest.json', withSlash(baseUrl)), {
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
  return manifest.data;
}

/** What an engine folder says about itself, in `build.json`; the Mac app reads it too. */
const BuildFile = z.object({
  build: z.number().int(),
  version: z.string(),
  minShellBuild: z.number().int(),
});

/** Marks an engine folder the Mac app could not start, so it goes back to the one before. */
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
      const archive = join(partial, 'engine.tar.xz');
      await download(
        new URL(manifest.engine.path, withSlash(baseUrl)),
        archive,
        manifest,
        fetcher,
        onProgress,
      );
      await promisify(execFile)('/usr/bin/tar', ['-xJf', archive, '-C', partial]);
      await rm(archive);
      const built = BuildFile.parse(
        JSON.parse(await readFile(join(partial, 'build.json'), 'utf8')),
      );
      if (built.build !== manifest.build)
        throw new FeedError('The engine archive is for another build');
      await rm(target, { recursive: true, force: true });
      await rename(partial, target);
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
      if (stale) await rm(join(this.dir, name), { recursive: true, force: true });
    }
  }

  /** Forget a build, so it downloads again. */
  remove(build: number): Promise<void> {
    return rm(join(this.dir, String(build)), { recursive: true, force: true });
  }

  async #names(): Promise<string[]> {
    return readdir(this.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
  }
}

async function download(
  url: URL,
  file: string,
  manifest: UpdateManifest,
  fetcher: typeof fetch,
  onProgress: (progress: number) => void,
): Promise<void> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(30 * 60_000) });
  if (!response.ok || !response.body)
    throw new FeedError(`The engine download answered ${response.status}`);
  const hash = createHash('sha256');
  let received = 0;
  let reported = 0;
  const counted = Readable.fromWeb(response.body).on('data', (chunk: Buffer) => {
    hash.update(chunk);
    received += chunk.length;
    if (received > manifest.engine.size)
      counted.destroy(new FeedError('The engine download is too large'));
    // Every 1%, so a fast link doesn't flood the UI.
    const progress = received / manifest.engine.size;
    if (progress - reported >= 0.01) {
      reported = progress;
      onProgress(progress);
    }
  });
  await pipeline(counted, createWriteStream(file));
  if (received !== manifest.engine.size || hash.digest('hex') !== manifest.engine.sha256) {
    throw new FeedError('The engine download does not match its manifest');
  }
}

function withSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}
