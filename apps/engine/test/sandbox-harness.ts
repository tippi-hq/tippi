import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliSandbox } from '../src/cli-agents/acp-run.js';
import { KeptAgents } from '../src/cli-agents/kept-agents.js';
import type { Clock } from '../src/clock.js';
import type { Db } from '../src/db/database.js';
import { EngineEvents } from '../src/events.js';
import { addedFolders } from '../src/projects/added-folders.js';
import { projectDir } from '../src/projects/paths.js';
import { userPath } from '../src/sandbox/process-env.js';
import { Sandbox } from '../src/sandbox/sandbox.js';
import { findGit } from '../src/snapshots/find-git.js';
import { Snapshots } from '../src/snapshots/snapshots.js';
import { storeFiles, storeKnown } from '../src/snapshots/stores.js';

/** Found once: reading the user's PATH starts a login shell. */
let gitPath: Promise<string | undefined> | undefined;

/** Starts CLIs as they are: for tests of how the engine talks to them, not of the sandbox. */
export const unsandboxed: CliSandbox = async (_cli, argv, env) => {
  const [command = '', ...args] = argv;
  return { command, args, env: { ...process.env, ...env } as Record<string, string> };
};

/**
 * Sandbox and snapshots in a fresh temporary folder. Commands run unwrapped: for tests that
 * aren't about the sandbox, so they run anywhere. With `db`, projects' added folders are found
 * there, as the engine finds them.
 */
export function testSandbox(
  clock: Clock,
  options: { events?: EngineEvents; dir?: string; db?: Db } = {},
) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'tippi-sandbox-'));
  const projects = join(dir, 'projects');
  const { db } = options;
  const added = async (projectId: string) => (db ? addedFolders(db, projectId) : []);
  const sandbox = new Sandbox({
    folders: {
      home: join(dir, 'home'),
      user: 'tester',
      tippiHome: join(dir, 'tippi-home'),
      projects,
      engineFiles: [],
      userFiles: async () => [],
      sshFiles: async () => [],
    },
    events: options.events ?? new EngineEvents(),
    backend: async () => ({ backend: { name: 'none', command: (_policy, argv) => [...argv] } }),
    path: async () => ({ path: process.env.PATH ?? '', complete: true }),
    sshAgentSocket: undefined,
    lang: undefined,
    network: async () => ({}),
    tenantOf: async () => undefined,
    addedFolders: async (projectId) => (await added(projectId)).map((folder) => folder.path),
  });
  const snapshots = new Snapshots({
    store: join(dir, 'snapshots'),
    files: async (key) =>
      db
        ? storeFiles(db, (id) => projectDir(projects, id), key)
        : { root: projectDir(projects, key) },
    known: async (key) => (db ? storeKnown(db, key) : true),
    folders: added,
    clock,
    git: () => (gitPath ??= userPath().then(({ path }) => findGit(path))),
  });
  return { dir, projects, sandbox, snapshots };
}

/** What chat and agent runs need of the sandbox, for tests that don't use it. */
export function sandboxDeps(clock: Clock) {
  const { sandbox, snapshots } = testSandbox(clock);
  return { sandbox, snapshots, kept: new KeptAgents() };
}
