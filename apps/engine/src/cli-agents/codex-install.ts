import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import type { CodexStatus } from '@tippi/protocol';
import { which } from './cli-agents.js';
import { installCli, installFailed } from './cli-sign-in.js';
import type { CodexDownload } from './codex-download.js';
import { followInstall, installerDownload, type OnInstall } from './install-progress.js';

/** The version codex-acp is made for. A test keeps it in step with pnpm-lock.yaml. */
const CODEX_VERSION = '0.177.4';

const run = promisify(execFile);

export interface CodexInstallOptions {
  fetchUrl?: typeof fetch;
  version?: string;
  /** Used in place of OpenAI's installer, on Windows. */
  download?: CodexDownload | undefined;
}

/**
 * Finds the Codex CLI, or installs it with OpenAI's installer. The app doesn't ship it: it is
 * over 400 MB, and most people who use Codex already have it.
 */
export class CodexInstall {
  readonly #stop = new AbortController();
  #installing = 0;
  #failure: string | undefined;
  /** The last download, done or not. */
  #downloaded: Promise<void> = Promise.resolve();
  readonly #fetchUrl: typeof fetch;
  readonly #version: string;
  readonly #download: CodexDownload | undefined;

  constructor({ fetchUrl = fetch, version = CODEX_VERSION, download }: CodexInstallOptions = {}) {
    this.#fetchUrl = fetchUrl;
    this.#version = version;
    this.#download = download;
  }

  async status(): Promise<CodexStatus> {
    if (this.#installing) return { state: 'downloading', receivedBytes: 0, totalBytes: null };
    if (await this.#installed()) return { state: 'ready' };
    if (this.#failure) return { state: 'failed', error: this.#failure };
    return { state: 'missing' };
  }

  /**
   * Starts the install in the background if Codex isn't here, and says where it stands. A
   * failed install is reported by `status`, so this never rejects.
   */
  async prepare(): Promise<CodexStatus> {
    if (!this.#installing && !(await this.#installed())) this.#install().catch(() => undefined);
    return this.status();
  }

  /** The Codex binary to run, installed first if needed. */
  async path(onInstall: OnInstall = () => undefined, signal?: AbortSignal): Promise<string> {
    const installed = await this.#installed();
    if (installed) return installed;
    const download = this.#download?.inProgress ?? installerDownload('codex');
    return followInstall(download, onInstall, () => this.#install(signal));
  }

  /** Stops the installs still running. */
  close(): void {
    this.#stop.abort();
  }

  /**
   * Safe to run twice at once: OpenAI's installer holds a lock and downloads take turns, so the
   * second finds the first one's work done. Counted before the first await, so `status` sees it.
   */
  async #install(signal?: AbortSignal): Promise<string> {
    this.#installing++;
    this.#failure = undefined;
    const stop = signal ? AbortSignal.any([signal, this.#stop.signal]) : this.#stop.signal;
    try {
      if (this.#download) return await this.#runDownload(this.#download, stop);
      return await installCli('codex', {
        signal: stop,
        fetchUrl: this.#fetchUrl,
        find: () => this.#installed(),
        env: {
          CODEX_RELEASE: this.#version,
          CODEX_NON_INTERACTIVE: '1',
          // With ~/.local/bin on it, and no older Codex, it leaves the user's shell profile alone.
          PATH: [userBin(), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
        },
      });
    } catch (error) {
      stop.throwIfAborted();
      this.#failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.#installing--;
    }
  }

  async #runDownload(download: CodexDownload, signal: AbortSignal): Promise<string> {
    const next = this.#downloaded.then(async () => {
      if (!(await this.#installed())) await download.run(this.#fetchUrl, signal);
    });
    this.#downloaded = next.catch(() => undefined);
    try {
      // Its turn may be minutes away, so a caller that cancels doesn't wait for it.
      await Promise.race([next, aborted(signal)]);
      const installed = await this.#installed();
      if (!installed) throw new Error('The download holds no Codex that runs');
      return installed;
    } catch (error) {
      signal.throwIfAborted();
      throw installFailed('codex', error);
    }
  }

  /** The first new enough: an old one on PATH mustn't hide the one we installed. */
  async #installed(): Promise<string | undefined> {
    const own = this.#download?.path ?? join(userBin(), 'codex');
    for (const codex of [await which('codex'), own]) {
      if (codex && (await isAtLeast(codex, this.#version))) return codex;
    }
    return undefined;
  }
}

/** Rejects when `signal` aborts, with its reason. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** Where OpenAI's installer puts the command. */
function userBin(): string {
  return join(homedir(), '.local', 'bin');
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
