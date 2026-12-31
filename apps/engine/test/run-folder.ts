import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

const PREFIX = 'tippi-run-';
const DAY_MS = 86_400_000;
/** Where Node and the programs tests start look for the temp folder, on every system. */
const VARIABLES = ['TMPDIR', 'TEMP', 'TMP'];

/** Gives the run a temp folder of its own, so that nothing its tests leave there outlives it. */
export default function setup({ vitest }: TestProject) {
  const before = VARIABLES.map((name) => [name, process.env[name]] as const);
  const folder = createRunFolder(tmpdir());
  for (const name of VARIABLES) process.env[name] = folder;
  // Not a teardown: that runs while workers are alive, and Windows keeps files they have open.
  vitest.onClose(() => {
    removeFolder(folder);
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

/** A new run's folder in `parent`, once the folders that killed runs left there are gone. */
export function createRunFolder(parent: string): string {
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (!entry.name.startsWith(PREFIX) || !entry.isDirectory()) continue;
    const folder = join(parent, entry.name);
    // A newer one may be another run's, still going.
    const changedAt = lstatSync(folder, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    if (Date.now() - changedAt > DAY_MS) removeFolder(folder);
  }
  return mkdtempSync(join(parent, PREFIX));
}

/** Deletes a folder, or warns that it is still there: that says nothing about the tests. */
export function removeFolder(folder: string): void {
  const remove = () => rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  try {
    try {
      remove();
    } catch {
      // Tests make folders read-only, and what is in those can't be deleted.
      makeWritable(folder);
      remove();
    }
  } catch (error) {
    console.warn(`Couldn’t delete the tests’ temp folder ${folder}:`, error);
  }
}

function makeWritable(folder: string): void {
  chmodSync(folder, 0o700);
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) makeWritable(join(folder, entry.name));
  }
}
