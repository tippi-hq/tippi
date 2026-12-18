import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { COMPOSIO_URL } from './connectors/composio.js';

/** The published base image (apps/guest); versions are kept forever. */
const BASE_IMAGE = 'ghcr.io/tippi-hq/tippi-base:1.0.0';

const Env = z.object({
  TIPPI_HOME: z.string().min(1).optional(),
  TIPPI_DATABASE_URL: z.url().optional(),
  TIPPI_HOST: z.string().default('127.0.0.1'),
  TIPPI_PORT: z.coerce.number().int().min(0).max(65_535).default(0),
  TIPPI_TOKEN: z.string().min(32).optional(),
  TIPPI_WEB_DIR: z.string().min(1).optional(),
  TIPPI_ROLES_DIR: z.string().min(1).optional(),
  TIPPI_PARENT_PID: z.coerce.number().int().positive().optional(),
  TIPPI_SANDBOX_URL: z.url().optional(),
  TIPPI_SANDBOX_TOKEN: z.string().min(16).optional(),
  TIPPI_SANDBOX_IMAGE: z.string().min(1).default(BASE_IMAGE),
  TIPPI_COMPOSIO_URL: z.url().default(COMPOSIO_URL),
  // The Mac app passes the release it runs; an engine started any other way is not a release.
  TIPPI_VERSION: z.string().min(1).default('dev'),
  TIPPI_BUILD: z.coerce.number().int().nonnegative().default(0),
  TIPPI_SHELL_BUILD: z.coerce.number().int().nonnegative().optional(),
  TIPPI_UPDATES_URL: z.url().optional(),
});

export interface EngineConfig {
  /** Where local data lives: database, workspaces, install identity. */
  home: string;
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
  /** The Mac shell's sandbox host; without it the engine uses Docker if present. */
  sandbox: { url: string | undefined; token: string | undefined; image: string };
  /** Composio's API; the relay will take its place by default (CON-1). */
  composioUrl: string;
  /** This engine's release, and the app's (CFBundleVersion) when the Mac app started it. */
  release: { version: string; build: number; shellBuild: number | undefined };
  /** The update feed's base URL. Without it, and without the app, nothing updates. */
  updatesUrl: string | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) throw new Error('Invalid engine environment', { cause: parsed.error });
  const vars = parsed.data;
  const home = vars.TIPPI_HOME ?? join(homedir(), 'Library', 'Application Support', 'tippi');
  return {
    home,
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
    sandbox: {
      url: vars.TIPPI_SANDBOX_URL,
      token: vars.TIPPI_SANDBOX_TOKEN,
      image: vars.TIPPI_SANDBOX_IMAGE,
    },
    composioUrl: vars.TIPPI_COMPOSIO_URL,
    release: {
      version: vars.TIPPI_VERSION,
      build: vars.TIPPI_BUILD,
      shellBuild: vars.TIPPI_SHELL_BUILD,
    },
    updatesUrl: vars.TIPPI_UPDATES_URL,
  };
}
