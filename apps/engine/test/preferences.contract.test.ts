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
      textSize: 'large',
      newChatAgent: '01JH7Z4ZP8Q8M2G0Q3S6V9W1XY',
    });
    await updateAppPreferences(db, systemClock, 'tenant', { sendWith: 'meta-enter' });

    expect(await appPreferences(db, 'tenant')).toEqual({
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

  it('reads a stored choice that no longer fits as its default, and keeps the others', async () => {
    await updateAppPreferences(db, systemClock, 'tenant', { sendWith: 'meta-enter' });
    await db.kysely
      .insertInto('settings')
      .values([
        { tenant_id: 'tenant', key: 'preferences.textSize', value: '"huge"', updated_at: 1 },
        { tenant_id: 'tenant', key: 'preferences.newChatAgent', value: '{', updated_at: 1 },
      ])
      .execute();

    expect(await appPreferences(db, 'tenant')).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      sendWith: 'meta-enter',
    });
    await updateAppPreferences(db, systemClock, 'tenant', { textSize: 'large' });
    expect((await appPreferences(db, 'tenant')).textSize).toBe('large');
  });
});
