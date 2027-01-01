import { DEFAULT_APP_PREFERENCES } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { systemClock } from '../src/clock.js';
import type { Db } from '../src/db/database.js';
import { appPreferences, updateAppPreferences } from '../src/preferences.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';

describe.each(DATABASE_KINDS)('app preferences (%s)', (kind) => {
  let db: Db;

  beforeEach(async () => {
    db = await freshDatabase(kind);
  });

  afterEach(async () => {
    await db.close();
  });

  it('starts at the defaults, and keeps what the user picks for their own workspace', async () => {
    expect(await appPreferences(db, 'tenant')).toEqual(DEFAULT_APP_PREFERENCES);

    const large = await updateAppPreferences(db, systemClock, 'tenant', { textSize: 'large' });
    expect(large).toEqual({ ...DEFAULT_APP_PREFERENCES, textSize: 'large' });
    expect(await appPreferences(db, 'tenant')).toEqual(large);
    expect(await appPreferences(db, 'other')).toEqual(DEFAULT_APP_PREFERENCES);
  });

  it('changes only the choices given, leaving the others as they were', async () => {
    await updateAppPreferences(db, systemClock, 'tenant', {
      theme: 'dark',
      textSize: 'large',
      newChatAgent: '01JH7Z4ZP8Q8M2G0Q3S6V9W1XY',
    });
    await updateAppPreferences(db, systemClock, 'tenant', { sendWith: 'meta-enter' });

    expect(await appPreferences(db, 'tenant')).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      theme: 'dark',
      textSize: 'large',
      sendWith: 'meta-enter',
      newChatAgent: '01JH7Z4ZP8Q8M2G0Q3S6V9W1XY',
    });
  });

  it('keeps both of two changes made at once, from two windows', async () => {
    await Promise.all([
      updateAppPreferences(db, systemClock, 'tenant', { textSize: 'large' }),
      updateAppPreferences(db, systemClock, 'tenant', { sendWith: 'meta-enter' }),
    ]);

    expect(await appPreferences(db, 'tenant')).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      textSize: 'large',
      sendWith: 'meta-enter',
    });
  });

  it('adds to and removes from lists item by item', async () => {
    const draft = { text: 'Half a thought', filesId: null };
    await updateAppPreferences(db, systemClock, 'tenant', {
      tabs: { a: 1, b: 2 },
      tabVisits: { a: 3, b: 4 },
      drafts: { a: draft, new: { ...draft, agentId: 'max' } },
    });
    await updateAppPreferences(db, systemClock, 'tenant', {
      tabs: { a: null, c: 3 },
      tabVisits: { a: null, c: 5 },
      drafts: { a: null },
    });

    expect(await appPreferences(db, 'tenant')).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      tabs: { b: 2, c: 3 },
      tabVisits: { b: 4, c: 5 },
      drafts: { new: { ...draft, agentId: 'max' } },
    });
  });

  it('keeps them all in one settings row', async () => {
    await updateAppPreferences(db, systemClock, 'tenant', { theme: 'dark', tabs: { a: 1 } });
    await updateAppPreferences(db, systemClock, 'tenant', { paneWidth: 500 });

    const rows = await db.kysely.selectFrom('settings').select('key').execute();
    expect(rows).toEqual([{ key: 'preferences' }]);
  });

  it('reads a stored choice that no longer fits as its default, and keeps the others', async () => {
    const store = (value: string) =>
      db.kysely
        .insertInto('settings')
        .values({ tenant_id: 'tenant', key: 'preferences', value, updated_at: 1 })
        .onConflict((conflict) => conflict.columns(['tenant_id', 'key']).doUpdateSet({ value }))
        .execute();
    await store(JSON.stringify({ textSize: 'huge', tabs: ['a'], sendWith: 'meta-enter' }));
    expect(await appPreferences(db, 'tenant')).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      sendWith: 'meta-enter',
    });

    // A newer version's choices are still there for it after a change made here.
    await updateAppPreferences(db, systemClock, 'tenant', { paneWidth: 500 });
    const row = await db.kysely.selectFrom('settings').select('value').executeTakeFirstOrThrow();
    expect(JSON.parse(row.value)).toMatchObject({ textSize: 'huge', paneWidth: 500 });

    await store('{');
    expect(await appPreferences(db, 'tenant')).toEqual(DEFAULT_APP_PREFERENCES);
    await updateAppPreferences(db, systemClock, 'tenant', { textSize: 'large' });
    expect((await appPreferences(db, 'tenant')).textSize).toBe('large');
  });
});
