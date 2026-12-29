import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { access, constants } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SubscriptionSourceKind } from '@tippi/protocol';
import { type CliAgentKind, which } from '../cli-agents/cli-agents.js';
import type { EngineConfig } from '../config.js';
import type { Db } from '../db/database.js';
import type { EngineEvents } from '../events.js';
import { addedFolders } from '../projects/added-folders.js';
import { bubblewrapCommand } from './bubblewrap.js';
import { windowsCertificates } from './certificates.js';
import { gitConfigFiles } from './git-config.js';
import { CERTIFICATE_ENV, developerToolCache, NETWORK_ENV, userPath } from './process-env.js';
import { type BackendCheck, Sandbox } from './sandbox.js';
import { SANDBOX_EXEC, seatbeltCommand } from './seatbelt.js';
import { sshConfigFiles } from './ssh-config.js';
import { detectWindows } from './windows.js';

const run = promisify(execFile);

/** The project sandboxes on this machine. */
export function createSandbox(config: EngineConfig, db: Db, events: EngineEvents): Sandbox {
  const network = Object.fromEntries(
    NETWORK_ENV.flatMap((name) => {
      const value = process.env[name];
      return value ? [[name, value]] : [];
    }),
  );
  const certificates = CERTIFICATE_ENV.flatMap((name) => network[name] ?? []);
  let included: Promise<string[]> | undefined;
  let sshIncluded: Promise<string[]> | undefined;
  let settings: Promise<Record<string, string>> | undefined;
  return new Sandbox({
    folders: {
      home: config.userHome,
      user: userInfo().username,
      tippiHome: config.home,
      projects: config.projects,
      // The engine's code, and the certificate files the proxy settings name. On Windows, also the
      // certificates below, and the Codex it downloads with the helpers Codex runs (rg).
      engineFiles: [
        ...engineFiles(),
        ...certificates,
        ...(process.platform === 'win32' ? [join(config.home, 'tools')] : []),
      ],
      // Read once: the user's git and ssh configs rarely change while the app runs.
      userFiles: () =>
        (included ??= Promise.all([gitConfigFiles(config.userHome), developerToolCache()]).then(
          (files) => files.flat(),
        )),
      sshFiles: () => (sshIncluded ??= sshConfigFiles(config.userHome)),
    },
    events,
    backend: () => detectBackend(config.userHome),
    path: () => userPath(),
    sshAgentSocket: process.env.SSH_AUTH_SOCK,
    lang: process.env.LANG,
    // Once per start: what the PC trusts rarely changes.
    network: () =>
      (settings ??=
        process.platform === 'win32'
          ? windowsCertificates(join(config.home, 'tools'), network)
          : Promise.resolve(network)),
    tenantOf: async (projectId) =>
      (
        await db.kysely
          .selectFrom('projects')
          .select('tenant_id')
          .where('id', '=', projectId)
          .executeTakeFirst()
      )?.tenant_id,
    addedFolders: async (projectId) =>
      (await addedFolders(db, projectId)).map((folder) => folder.path),
  });
}

/** Seatbelt on a Mac; bubblewrap on Linux, and our own on Windows, if set up and allowed to run. */
export async function detectBackend(home = homedir()): Promise<BackendCheck> {
  if (process.platform === 'darwin') {
    try {
      await access(SANDBOX_EXEC, constants.X_OK);
    } catch {
      return { problem: 'macOS sandbox-exec is missing, so commands can’t run sandboxed.' };
    }
    return { backend: { name: 'seatbelt', command: seatbeltCommand } };
  }
  if (process.platform === 'linux') {
    const bwrap = await which('bwrap');
    if (!bwrap) {
      return { problem: 'Install bubblewrap (bwrap) so commands can run sandboxed.' };
    }
    try {
      // The parts of every command line that need user namespaces.
      const probe = ['--unshare-pid', '--unshare-ipc', '--ro-bind', '/', '/', '--dev', '/dev'];
      await run(bwrap, [...probe, '--proc', '/proc', 'true'], { timeout: 10_000 });
    } catch (error) {
      return {
        problem: `bubblewrap can’t create a sandbox here (are unprivileged user namespaces allowed?): ${String(error)}`,
      };
    }
    return {
      backend: {
        name: 'bubblewrap',
        command: (policy, argv) => bubblewrapCommand(bwrap, policy, argv, kindOf, userRuntime()),
      },
    };
  }
  if (process.platform === 'win32') return detectWindows(home);
  return { problem: 'Commands can run sandboxed only on macOS, Windows and Linux.' };
}

/** The user's runtime folder on Linux, if there is one. */
function userRuntime(): string | undefined {
  const uid = process.getuid?.();
  return uid === undefined ? undefined : `/run/user/${uid}`;
}

function kindOf(path: string): 'dir' | 'file' | 'link' | 'other' | undefined {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return 'link';
    return info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other';
  } catch {
    return undefined;
  }
}

/**
 * Code a CLI adapter runs from inside the sandbox: the Node runtime, the engine's own files and
 * the packages it loads (`node_modules`, which pnpm keeps at the repository's root).
 */
function engineFiles(): string[] {
  const files = [
    dirname(realpathSync(process.execPath)),
    fileURLToPath(new URL('../', import.meta.url)),
  ];
  for (const specifier of ['@agentclientprotocol/sdk', '@agentclientprotocol/codex-acp']) {
    try {
      const file = realpathSync(fileURLToPath(import.meta.resolve(specifier)));
      const at = file.indexOf(`${sep}node_modules${sep}`);
      if (at >= 0) files.push(file.slice(0, at + `${sep}node_modules`.length));
    } catch (error) {
      // Bundled into the engine, so nothing to read on disk.
      if (!(error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND')) {
        throw error;
      }
    }
  }
  return [...new Set(files)];
}

/** Subscriptions the user has added, oldest first: the coding agents available to them. */
export async function subscriptionsOf(db: Db, tenantId: string): Promise<CliAgentKind[]> {
  const rows = await db.kysely
    .selectFrom('model_sources')
    .select('kind')
    .where('tenant_id', '=', tenantId)
    .orderBy('created_at')
    .execute();
  return rows.flatMap((row) => {
    const kind = SubscriptionSourceKind.safeParse(row.kind);
    return kind.success ? [kind.data] : [];
  });
}
