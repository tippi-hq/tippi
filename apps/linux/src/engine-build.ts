import { z } from 'zod';

/** `build.json`, written when an engine is packed. */
const BuildFile = z.object({
  build: z.number().int().nonnegative(),
  version: z.string(),
  minShellBuild: z.number().int().nonnegative(),
  /** Where updates come from. Only the one in the app itself counts, and only a release has it. */
  updatesUrl: z.url().optional(),
});

/**
 * An engine the app can run: the one it came with, or a newer one the engine downloaded into
 * `<home>/engines/<build>/`. Both hold `engine/`, `web/`, `roles/` and `build.json`.
 */
export interface EngineBuild extends z.infer<typeof BuildFile> {
  root: string;
  /** Downloaded rather than shipped with the app, so the app can go back from it. */
  downloaded: boolean;
}

/** Marks a downloaded engine that would not start. The engine reports it and offers Try again. */
export const FAILED_MARKER = 'failed';
/** Marks one that once ran past its first moments: a later crash is not the update's fault. */
export const STARTED_MARKER = 'started';

/** The files an engine build is read from, so the choice can be tested without a disk. */
export interface BuildFiles {
  read(path: string): string | undefined;
  list(folder: string): string[];
}

export function readBuild(
  files: BuildFiles,
  root: string,
  downloaded: boolean,
): EngineBuild | undefined {
  const text = files.read(`${root}/build.json`);
  if (text === undefined) return undefined;
  try {
    return { ...BuildFile.parse(JSON.parse(text)), root, downloaded };
  } catch {
    // A half-written download: as good as not there.
    return undefined;
  }
}

/**
 * The newest engine this app can run: its own, or a downloaded one that is newer, needs no newer
 * app and has not failed to start (on disk, or in `failed` this session).
 */
export function newestBuild(
  files: BuildFiles,
  own: EngineBuild,
  home: string,
  shellBuild: number,
  failed: ReadonlySet<number>,
): EngineBuild {
  const folder = `${home}/engines`;
  const downloaded = files.list(folder).flatMap((name) => {
    if (!/^\d+$/.test(name) || failed.has(Number(name))) return [];
    const root = `${folder}/${name}`;
    if (files.read(`${root}/${FAILED_MARKER}`) !== undefined) return [];
    const build = readBuild(files, root, true);
    return build && build.minShellBuild <= shellBuild ? [build] : [];
  });
  return [own, ...downloaded].reduce((best, each) => (each.build > best.build ? each : best));
}
