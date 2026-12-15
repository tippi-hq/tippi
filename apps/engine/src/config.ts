import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const Env = z.object({
  DOTKIN_HOME: z.string().min(1).optional(),
  DOTKIN_DATABASE_URL: z.url().optional(),
  DOTKIN_HOST: z.string().default('127.0.0.1'),
  DOTKIN_PORT: z.coerce.number().int().min(0).max(65_535).default(0),
  DOTKIN_TOKEN: z.string().min(32).optional(),
  DOTKIN_WEB_DIR: z.string().min(1).optional(),
  DOTKIN_ROLES_DIR: z.string().min(1).optional(),
  DOTKIN_PARENT_PID: z.coerce.number().int().positive().optional(),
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
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) throw new Error('Invalid engine environment', { cause: parsed.error });
  const vars = parsed.data;
  const home = vars.DOTKIN_HOME ?? join(homedir(), 'Library', 'Application Support', 'Dotkin');
  return {
    home,
    database: vars.DOTKIN_DATABASE_URL
      ? { kind: 'postgres', url: vars.DOTKIN_DATABASE_URL }
      : { kind: 'sqlite', path: join(home, 'engine.db') },
    host: vars.DOTKIN_HOST,
    port: vars.DOTKIN_PORT,
    token: vars.DOTKIN_TOKEN ?? randomBytes(32).toString('base64url'),
    webDir:
      vars.DOTKIN_WEB_DIR ?? fileURLToPath(new URL('../../web/.output/public', import.meta.url)),
    rolesDir: vars.DOTKIN_ROLES_DIR ?? fileURLToPath(new URL('../../../roles', import.meta.url)),
    parentPid: vars.DOTKIN_PARENT_PID,
  };
}
