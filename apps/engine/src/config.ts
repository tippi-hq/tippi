import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { COMPOSIO_URL } from './connectors/composio.js';
import { REGISTRY_URL } from './connectors/registry.js';

const Env = z.object({
  HOME: z.string().min(1).optional(),
  TIPPI_HOME: z.string().min(1).optional(),
  TIPPI_DATABASE_URL: z.url().optional(),
  TIPPI_HOST: z.string().default('127.0.0.1'),
  TIPPI_PORT: z.coerce.number().int().min(0).max(65_535).default(0),
  TIPPI_TOKEN: z.string().min(32).optional(),
  TIPPI_WEB_DIR: z.string().min(1).optional(),
  TIPPI_ROLES_DIR: z.string().min(1).optional(),
  TIPPI_PARENT_PID: z.coerce.number().int().positive().optional(),
  TIPPI_COMPOSIO_URL: z.url().default(COMPOSIO_URL),
  TIPPI_REGISTRY_URL: z.url().default(REGISTRY_URL),
  // The app passes the release it runs; an engine started any other way is not a release.
  TIPPI_VERSION: z.string().min(1).default('dev'),
  TIPPI_BUILD: z.coerce.number().int().nonnegative().default(0),
  TIPPI_SHELL_BUILD: z.coerce.number().int().nonnegative().optional(),
  TIPPI_UPDATES_URL: z.url().optional(),
  /** Set by Velopack's updater on Windows, for the app it starts once it is done. */
  VELOPACK_RESTART: z.string().optional(),
  TIPPI_PUSH_URL: z.url().default('https://relay.tippi.dev'),
  // Set by an app that keeps the vault's master key: in the Mac's keychain, or its own store.
  TIPPI_KEYCHAIN: z.literal('app').optional(),
});

export interface EngineConfig {
  /** Where local data lives: database, install identity, snapshots. */
  home: string;
  /** The user's home folder. */
  userHome: string;
  /** Project folders, one per project: `~/tippi/<project ID>` (WS-2). */
  projects: string;
  database: { kind: 'sqlite'; path: string } | { kind: 'postgres'; url: string };
  host: string;
  port: number;
  /** Per-launch token every API request must carry. */
  token: string;
  /** Static web UI build to serve. Defaults to the repo's build; the app bundle sets it. */
  webDir: string;
  /** Role templates (`<id>/role.md`). Defaults to the repo's `roles/`; the app bundle sets it. */
  rolesDir: string;
  /** The app that started the engine. The engine stops when it is gone, even after a crash. */
  parentPid: number | undefined;
  /** Composio's API; the relay will take its place by default (CON-1). */
  composioUrl: string;
  /** The tippi Registry's list of ready-made connectors (CON-6). */
  registryUrl: string;
  /** This engine's release, and the app's when the app started it. */
  release: { version: string; build: number; shellBuild: number | undefined };
  /** The updater started the app: whichever app this is now, the install wasn't cut short. */
  updaterDone: boolean;
  /** The update feed's base URL. Without it, and without the app, nothing updates. */
  updatesUrl: string | undefined;
  /** tippi's own relay, the only one that can wake phones (RLY-2). */
  pushUrl: string;
  /** Where the vault's master key lives: with the app, or in the Mac's keychain directly. */
  keychain: 'app' | 'system';
}

/** Where this system keeps apps' data. The app shells look for downloaded engines there too. */
export function dataFolder(
  userHome: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'darwin') return join(userHome, 'Library', 'Application Support');
  if (platform === 'win32') return env.LOCALAPPDATA ?? join(userHome, 'AppData', 'Local');
  return env.XDG_DATA_HOME ?? join(userHome, '.local', 'share');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) throw new Error('Invalid engine environment', { cause: parsed.error });
  const vars = parsed.data;
  // Git Bash sets HOME on Windows, and not always to a Windows path.
  const userHome = process.platform === 'win32' ? homedir() : (vars.HOME ?? homedir());
  const home = vars.TIPPI_HOME ?? join(dataFolder(userHome, env), 'tippi');
  return {
    home,
    userHome,
    projects: join(userHome, 'tippi'),
    database: vars.TIPPI_DATABASE_URL
      ? { kind: 'postgres', url: vars.TIPPI_DATABASE_URL }
      : { kind: 'sqlite', path: join(home, 'engine.db') },
    host: vars.TIPPI_HOST,
    port: vars.TIPPI_PORT,
    token: vars.TIPPI_TOKEN ?? randomBytes(32).toString('base64url'),
    webDir:
      vars.TIPPI_WEB_DIR ?? fileURLToPath(new URL('../../web/.output/public', import.meta.url)),
    rolesDir: vars.TIPPI_ROLES_DIR ?? fileURLToPath(new URL('../../../roles', import.meta.url)),
    parentPid: vars.TIPPI_PARENT_PID,
    composioUrl: vars.TIPPI_COMPOSIO_URL,
    registryUrl: vars.TIPPI_REGISTRY_URL,
    pushUrl: vars.TIPPI_PUSH_URL,
    release: {
      version: vars.TIPPI_VERSION,
      build: vars.TIPPI_BUILD,
      shellBuild: vars.TIPPI_SHELL_BUILD,
    },
    updaterDone: vars.VELOPACK_RESTART !== undefined,
    updatesUrl: vars.TIPPI_UPDATES_URL,
    keychain: vars.TIPPI_KEYCHAIN ?? 'system',
  };
}
