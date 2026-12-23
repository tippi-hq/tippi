import { type Kysely, sql } from 'kysely';

const PREFIX = 'preferences.';

/**
 * App preferences go from a settings row per choice (TP-309) into one row (TP-312). The old rows
 * stay: an older engine still reads them if this update rolls back. Safe to run again: SQLite commits
 * the rows before the migration is marked as done.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ tenant_id: string; key: string; value: string; updated_at: number }>`
    select tenant_id, key, value, updated_at from settings where key like ${`${PREFIX}%`}`.execute(
    db,
  );
  for (const [tenantId, own] of Map.groupBy(rows, (row) => row.tenant_id)) {
    const choices = Object.fromEntries(
      own.map((row) => [row.key.slice(PREFIX.length), storedChoice(row.value)]),
    );
    const updatedAt = Math.max(...own.map((row) => row.updated_at));
    await sql`insert into settings (tenant_id, key, value, updated_at)
      values (${tenantId}, 'preferences', ${JSON.stringify(choices)}, ${updatedAt})
      on conflict (tenant_id, key) do nothing`.execute(db);
  }
}

function storedChoice(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Left out of the new row, so it reads as its default, as it did before.
    return undefined;
  }
}
