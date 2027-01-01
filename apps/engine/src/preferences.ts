import {
  AppPreferences,
  changePreferences,
  DEFAULT_APP_PREFERENCES,
  type UpdateAppPreferences,
} from '@tippi/protocol';
import type { Clock } from './clock.js';
import type { Db } from './db/database.js';
import { type Tx, transaction } from './db/transaction.js';
import { log } from './log.js';

/** One settings row holds them all, as JSON (TP-312). */
const KEY = 'preferences';
const StoredPreferences = AppPreferences.partial();

/** How the app looks and behaves, and where the user left off in it (TP-309, TP-312). */
export async function appPreferences(db: Db, tenantId: string): Promise<AppPreferences> {
  const row = await db.kysely
    .selectFrom('settings')
    .select('value')
    .where('tenant_id', '=', tenantId)
    .where('key', '=', KEY)
    .executeTakeFirst();
  return row ? fromStored(storedChoices(row.value)) : DEFAULT_APP_PREFERENCES;
}

/** Each choice is read alone, so one that no longer fits is its default without losing the rest. */
function fromStored(stored: object): AppPreferences {
  let preferences = DEFAULT_APP_PREFERENCES;
  for (const [field, choice] of Object.entries(stored)) {
    const parsed = StoredPreferences.safeParse({ [field]: choice });
    if (parsed.success) preferences = { ...preferences, ...parsed.data };
    else log.warn('preferences.invalid_stored', { field });
  }
  return preferences;
}

function storedChoices(text: string): object {
  try {
    const stored: unknown = JSON.parse(text);
    if (typeof stored === 'object' && stored !== null) return stored;
  } catch {
    // Logged below, with JSON that isn't an object.
  }
  log.warn('preferences.invalid_stored', { field: 'all' });
  return {};
}

/** Changes only what is given, and returns them all. */
export function updateAppPreferences(
  db: Db,
  clock: Clock,
  tenantId: string,
  change: UpdateAppPreferences,
): Promise<AppPreferences> {
  return transaction(db, (tx) => changeStored(tx, clock.now(), tenantId, () => change));
}

/** Deleted chats' tabs and unsent messages go with them, and so does what a deleted project had. */
export async function forgetChats(
  tx: Tx,
  now: number,
  tenantId: string,
  chatIds: string[],
  projectId?: string,
): Promise<void> {
  const gone = Object.fromEntries(chatIds.map((id) => [id, null]));
  const goneTabs = projectId ? { ...gone, [`project:${projectId}`]: null } : gone;
  await changeStored(tx, now, tenantId, ({ lastProject }) => ({
    drafts: gone,
    tabs: goneTabs,
    tabVisits: goneTabs,
    openProjects: projectId ? { [projectId]: null } : {},
    lastProject: lastProject === projectId ? null : lastProject,
  }));
}

async function changeStored(
  tx: Tx,
  now: number,
  tenantId: string,
  changeOf: (kept: AppPreferences) => UpdateAppPreferences,
): Promise<AppPreferences> {
  // Writing first locks the row, so two changes at once are made one after the other.
  const row = await tx.db
    .insertInto('settings')
    .values({ tenant_id: tenantId, key: KEY, value: '{}', updated_at: now })
    .onConflict((conflict) =>
      conflict.columns(['tenant_id', 'key']).doUpdateSet({ updated_at: now }),
    )
    .returning('value')
    .executeTakeFirstOrThrow();
  const stored = storedChoices(row.value);
  const kept = fromStored(stored);
  const change = changeOf(kept);
  const preferences = changePreferences(kept, change);
  // Only what changed is written: a choice from a newer version stays, for when it's back.
  const changed = Object.entries(preferences).filter(([field]) => field in change);
  await tx.db
    .updateTable('settings')
    .set({ value: JSON.stringify({ ...stored, ...Object.fromEntries(changed) }) })
    .where('tenant_id', '=', tenantId)
    .where('key', '=', KEY)
    .execute();
  return preferences;
}
