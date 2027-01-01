import { glob, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '../log.js';
import type { CliAgentKind } from './cli-agents.js';

/** Told that an install started, then how far it is, from 0 to 1. Null while that isn't known. */
export type OnInstall = (progress: number | null) => void;

/** The one large file an install downloads. */
export interface InstallDownload {
  folder: string;
  /** Finds the file in `folder`. */
  pattern: string;
  /** Roughly how big it gets. */
  bytes: number;
}

const LOOK_MS = 500;
const MB = 1_000_000;
/** As far as a download shows: its size is rough, and unpacking comes after it. */
const DOWNLOADED = 0.95;

/**
 * Where a vendor's installer keeps its download, as of December 2026. The installers don't say how
 * far they are. One that moves its file only loses the percentage.
 */
export function installerDownload(kind: CliAgentKind): InstallDownload {
  const home = homedir();
  switch (kind) {
    case 'claude-code':
      return { folder: join(home, '.claude', 'downloads'), pattern: 'claude-*', bytes: 340 * MB };
    case 'codex':
      return { folder: tmpdir(), pattern: 'tmp.*/codex-package*', bytes: 185 * MB };
    case 'antigravity': {
      const windows = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
      return process.platform === 'win32'
        ? { folder: join(windows, 'antigravity', 'staging'), pattern: 'agy*', bytes: 335 * MB }
        : { folder: join(home, '.cache/antigravity/staging'), pattern: 'agy*', bytes: 125 * MB };
    }
    case 'opencode':
      return { folder: tmpdir(), pattern: 'opencode_install_*/cli-*', bytes: 125 * MB };
  }
}

/** Runs an install, and tells `onInstall` how far its download is. It never goes back. */
export async function followInstall<Result>(
  download: InstallDownload,
  onInstall: OnInstall,
  install: () => Promise<Result>,
): Promise<Result> {
  const startedAt = Date.now();
  let furthest = 0;
  let ended = false;
  const look = async () => {
    const received = await receivedBytes(download, startedAt);
    const progress = Math.min(received / download.bytes, DOWNLOADED);
    if (ended || progress <= furthest) return;
    furthest = progress;
    onInstall(progress);
  };
  onInstall(null);
  let looking = false;
  const timer = setInterval(() => {
    // A temp folder can hold so much that one look takes longer than the wait for the next.
    if (looking) return;
    looking = true;
    look()
      .catch((error: unknown) => log.error('install.progress_failed', error))
      .finally(() => {
        looking = false;
      });
  }, LOOK_MS);
  try {
    return await install();
  } finally {
    ended = true;
    clearInterval(timer);
  }
}

/** The size of the download so far. A file from before `since` is what an earlier install left. */
async function receivedBytes(download: InstallDownload, since: number): Promise<number> {
  let largest = 0;
  for await (const name of glob(download.pattern, { cwd: download.folder })) {
    // The installer may have just moved or removed it.
    const file = await stat(join(download.folder, name)).catch(() => undefined);
    if (file?.isFile() && file.mtimeMs >= since) largest = Math.max(largest, file.size);
  }
  return largest;
}
