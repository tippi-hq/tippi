import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Clock, systemClock } from '../src/clock.js';
import type { Db } from '../src/db/database.js';
import { EngineEvents } from '../src/events.js';
import { ProjectStore } from '../src/projects/project-store.js';

/** A project store on the test's database, with its folders in a fresh temporary folder. */
export function testProjects(
  db: Db,
  options: { clock?: Clock; events?: EngineEvents; dir?: string; home?: string } = {},
): ProjectStore {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'tippi-projects-'));
  return new ProjectStore({
    db,
    clock: options.clock ?? systemClock,
    events: options.events ?? new EngineEvents(),
    folders: {
      // Apart from the projects folder, as on a Mac: one holding the other changes which rule refuses a folder.
      home: options.home ?? mkdtempSync(join(tmpdir(), 'tippi-home-')),
      tippiHome: join(dir, 'tippi-home'),
      projectsRoot: dir,
      runsFrom: async () => [],
    },
  });
}
