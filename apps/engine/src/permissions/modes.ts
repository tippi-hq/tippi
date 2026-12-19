import { DEFAULT_PERMISSION_MODE, PermissionMode, PermissionSettings } from '@tippi/protocol';
import type { Kysely } from 'kysely';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { Database } from '../db/schema.js';

const SETTING = 'permissions';

/** The app-wide default mode (SAFE-2). */
export async function permissionSettings(
  db: Kysely<Database>,
  tenantId: string,
): Promise<PermissionSettings> {
  const row = await db
    .selectFrom('settings')
    .select('value')
    .where('tenant_id', '=', tenantId)
    .where('key', '=', SETTING)
    .executeTakeFirst();
  return row
    ? parseJson(PermissionSettings, row.value, 'settings.permissions')
    : { mode: DEFAULT_PERMISSION_MODE };
}

export async function setPermissionSettings(
  db: Db,
  clock: Clock,
  tenantId: string,
  settings: PermissionSettings,
): Promise<void> {
  const value = JSON.stringify(settings);
  const now = clock.now();
  await db.kysely
    .insertInto('settings')
    .values({ tenant_id: tenantId, key: SETTING, value, updated_at: now })
    .onConflict((conflict) =>
      conflict.columns(['tenant_id', 'key']).doUpdateSet({ value, updated_at: now }),
    )
    .execute();
}

/**
 * The mode a new task runs in: its chat's own, else its agent's, else the app-wide default. Read
 * as the task starts, so a change applies from the next message.
 */
export async function modeFor(
  db: Kysely<Database>,
  tenantId: string,
  where: { sessionId: string | null; agentMode: PermissionMode | null },
): Promise<PermissionMode> {
  const session = where.sessionId
    ? await db
        .selectFrom('sessions')
        .select('permission_mode')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', where.sessionId)
        .executeTakeFirst()
    : undefined;
  const chosen = session?.permission_mode ?? where.agentMode;
  return chosen ? PermissionMode.parse(chosen) : (await permissionSettings(db, tenantId)).mode;
}
