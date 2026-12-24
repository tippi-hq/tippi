import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Attachment, MAX_UPLOAD_BYTES, type UploadProgress } from '@tippi/protocol';
import type { Clock } from '../clock.js';
import { log } from '../log.js';

const MB = 1024 * 1024;
const MAX_WAITING_BYTES = 1024 * MB;
const KEPT_MS = 24 * 60 * 60 * 1000;
const TIDY_EVERY_MS = 60 * 60 * 1000;

export class UploadError extends Error {
  constructor(
    readonly code: 'conflict' | 'too-large',
    message: string,
  ) {
    super(message);
    this.name = 'UploadError';
  }
}

/**
 * Files that a phone sends in pieces, until they are attached to a chat (CHAT-3, RLY-7). They are on
 * disk, so an upload goes on where it was after a restart. What was attached is noted there for a day
 * too, because a phone that missed the answer asks again.
 */
export class Uploads {
  #turn: Promise<unknown> = Promise.resolve();
  #tidying?: ReturnType<typeof setInterval>;

  constructor(
    private readonly folder: string,
    private readonly clock: Clock,
  ) {}

  /** Deletes what is too old, now and every hour. */
  start(): void {
    const tidy = () =>
      void this.#inTurn(() => this.#tidy()).catch((error: unknown) =>
        log.error('uploads.tidy_failed', error),
      );
    tidy();
    this.#tidying = setInterval(tidy, TIDY_EVERY_MS);
    this.#tidying.unref();
  }

  stop(): void {
    clearInterval(this.#tidying);
  }

  async progress(id: string): Promise<UploadProgress> {
    const attachment = await this.#attached(id);
    return { size: attachment?.size ?? (await this.#size(id)), attachment };
  }

  /** Adds a piece. The same one again changes nothing. */
  add(id: string, at: number, piece: Buffer): Promise<UploadProgress> {
    return this.#inTurn(async () => {
      // First, or it could delete the very file that this piece is for.
      const waiting = await this.#tidy();
      if (await this.#attached(id)) return this.progress(id);
      const size = await this.#size(id);
      if (at > size) throw new UploadError('conflict', 'A piece before this one is missing');
      const end = at + piece.length;
      if (end > MAX_UPLOAD_BYTES) {
        throw new UploadError('too-large', 'Files can be at most 50 MB');
      }
      if (waiting + piece.length > MAX_WAITING_BYTES) {
        throw new UploadError('too-large', 'Too many files are waiting to be attached');
      }
      const file = await open(this.#path(id), size === 0 ? 'w' : 'r+');
      try {
        const { bytesWritten } = await file.write(piece, 0, piece.length, at);
        if (bytesWritten !== piece.length) throw new Error('There is no room for the file');
      } finally {
        await file.close();
      }
      return { size: Math.max(size, end) };
    });
  }

  /** Hands the whole file to `keep`, once however often it is asked. */
  attach(id: string, keep: (content: Buffer) => Promise<Attachment>): Promise<Attachment> {
    return this.#inTurn(async () => {
      const known = await this.#attached(id);
      if (known) return known;
      const content = await readFile(this.#path(id)).catch(() => {
        throw new UploadError('conflict', 'This file has not been uploaded');
      });
      const attachment = await keep(content);
      await writeFile(this.#notePath(id), JSON.stringify(attachment));
      await rm(this.#path(id), { force: true });
      return attachment;
    });
  }

  /** Deletes what nobody has attached for a day. Returns how many bytes are left. */
  async #tidy(): Promise<number> {
    await mkdir(this.folder, { recursive: true });
    let total = 0;
    for (const name of await readdir(this.folder)) {
      const path = join(this.folder, name);
      const { size, mtimeMs } = await stat(path);
      if (this.clock.now() - mtimeMs > KEPT_MS) await rm(path, { force: true });
      else total += size;
    }
    return total;
  }

  async #size(id: string): Promise<number> {
    const info = await stat(this.#path(id)).catch(() => undefined);
    return info?.size ?? 0;
  }

  /** What it became, if it was attached already. */
  async #attached(id: string): Promise<Attachment | undefined> {
    try {
      return Attachment.parse(JSON.parse(await readFile(this.#notePath(id), 'utf8')));
    } catch {
      // There is none, or the engine ended while writing it.
      return undefined;
    }
  }

  #path(id: string): string {
    return join(this.folder, id);
  }

  #notePath(id: string): string {
    return join(this.folder, `${id}.json`);
  }

  /** One after the other: two at once could both find that there is room. */
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#turn.then(work, work);
    this.#turn = done.catch(() => undefined);
    return done;
  }
}
