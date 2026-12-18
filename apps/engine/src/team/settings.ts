import { DEFAULT_TEAM_SETTINGS, TeamSettings } from '@tippi/protocol';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';

const SETTING = 'team';

export async function teamSettings(db: Db, tenantId: string): Promise<TeamSettings> {
  const row = await db.kysely
    .selectFrom('settings')
    .select('value')
    .where('tenant_id', '=', tenantId)
    .where('key', '=', SETTING)
    .executeTakeFirst();
  return row ? parseJson(TeamSettings, row.value, 'settings.team') : DEFAULT_TEAM_SETTINGS;
}

export async function setTeamSettings(
  db: Db,
  clock: Clock,
  tenantId: string,
  settings: TeamSettings,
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
