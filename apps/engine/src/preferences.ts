import {
  type AppPreferences,
  DEFAULT_APP_PREFERENCES,
  UpdateAppPreferences,
} from '@tippi/protocol';
import type { Clock } from './clock.js';
import type { Db } from './db/database.js';
import { transaction } from './db/transaction.js';
import { log } from './log.js';

/**
 * One settings row per choice: a change writes only its own rows, so two at once never undo each
 * other, and a stored choice that no longer fits reads as its default without losing the rest.
 */
const PREFIX = 'preferences.';
const KEYS = Object.keys(DEFAULT_APP_PREFERENCES).map((field) => PREFIX + field);

/** How the app looks and behaves, from Settings (TP-309). */
export async function appPreferences(db: Db, tenantId: string): Promise<AppPreferences> {
  const rows = await db.kysely
    .selectFrom('settings')
    .select(['key', 'value'])
    .where('tenant_id', '=', tenantId)
    .where('key', 'in', KEYS)
    .execute();
  let preferences = DEFAULT_APP_PREFERENCES;
  for (const row of rows) {
    const field = row.key.slice(PREFIX.length);
    const parsed = UpdateAppPreferences.safeParse({ [field]: storedValue(row.value) });
    if (parsed.success && Object.values(parsed.data).some((choice) => choice !== undefined)) {
      preferences = { ...preferences, ...parsed.data };
    } else {
      log.warn('preferences.invalid_stored', { field });
    }
  }
  return preferences;
}

function storedValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Reads as invalid, and so as the default, below.
    return undefined;
  }
}

/** Changes only the choices given, and returns them all. */
export async function updateAppPreferences(
  db: Db,
  clock: Clock,
  tenantId: string,
  change: UpdateAppPreferences,
): Promise<AppPreferences> {
  const now = clock.now();
  await transaction(db, async (tx) => {
    for (const [field, choice] of Object.entries(change)) {
      if (choice === undefined) continue;
      const value = JSON.stringify(choice);
      await tx.db
        .insertInto('settings')
        .values({ tenant_id: tenantId, key: PREFIX + field, value, updated_at: now })
        .onConflict((conflict) =>
          conflict.columns(['tenant_id', 'key']).doUpdateSet({ value, updated_at: now }),
        )
        .execute();
    }
  });
  return appPreferences(db, tenantId);
}
