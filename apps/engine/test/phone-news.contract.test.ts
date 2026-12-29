import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DesktopNotice, NotificationType } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemClock } from '../src/clock.js';
import type { Db } from '../src/db/database.js';
import { PhoneNews } from '../src/phones/phone-news.js';
import { PhoneStore } from '../src/phones/phone-store.js';
import { isActive } from '../src/phones/presence.js';
import { type WakeResult, wakeThrough } from '../src/phones/wake.js';
import { memoryKeychain } from '../src/secrets/keychain.js';
import { Vault } from '../src/secrets/vault.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';

const PHONE = 'a'.repeat(43);
const OTHER = 'b'.repeat(43);
const KEY = 'k'.repeat(43);
const CHAT = '01JZ0000000000000000000001';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const ALL = { approval: true, error: true, finished: true, scheduled: true };

const notice = (
  id: string,
  type: NotificationType = 'approval',
): Extract<DesktopNotice, { event: 'notify' }> => ({
  event: 'notify',
  id,
  type,
  urgency: 'normal',
  sessionId: CHAT,
  focusId: null,
  title: 'Ada',
  body: 'Needs you',
  sound: false,
  quiet: false,
});
const over = (id: string): DesktopNotice => ({ event: 'withdraw', id });

describe.each(DATABASE_KINDS)('news for phones (%s)', (kind) => {
  let db: Db;
  let store: PhoneStore;
  let news: PhoneNews;
  let isAtComputer: boolean;
  let isUnread: boolean;
  /** The types of the updates in the chat that the user has yet to see. */
  let updates: NotificationType[];
  /** Happens while the database is asked for those. */
  let meanwhile: (() => Promise<void>) | undefined;
  let watching: Set<string>;
  let answer: WakeResult | 'unreachable';
  /** What the relay answers instead, once it does. */
  let pending: Promise<WakeResult> | undefined;
  /** The keys that the relay was asked to wake a phone with. */
  let woken: string[];
  /** What each notice is about. Its own ID says one thing more, so that no two are the same. */
  const about = (id: string) => id.slice(0, id.lastIndexOf(':'));
  const ids = async (phone = PHONE) => (await news.news(phone)).notices.map(({ id }) => about(id));
  /** Has the phone show everything, and returns the IDs. */
  const show = async () => {
    const shown = (await news.news(PHONE)).notices.map(({ id }) => id);
    news.told(PHONE, { shown, withdrawn: [] });
    return shown;
  };
  const withdrawn = async () => (await news.news(PHONE)).withdrawn;
  const secrets = async () => (await db.kysely.selectFrom('secrets').selectAll().execute()).length;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    db = await freshDatabase(kind);
    const vault = new Vault(db, memoryKeychain(), 'test', systemClock);
    store = new PhoneStore(db, vault, systemClock, 'tenant');
    await store.pair(PHONE, new Uint8Array(32));
    await store.setWakeKey(PHONE, KEY);
    isAtComputer = false;
    isUnread = true;
    updates = ['finished', 'scheduled'];
    meanwhile = undefined;
    watching = new Set();
    answer = 'sent';
    pending = undefined;
    woken = [];
    news = new PhoneNews({
      store,
      clock: systemClock,
      wake: async (key) => {
        woken.push(key);
        if (pending) return pending;
        if (answer === 'unreachable') throw new TypeError('fetch failed');
        return answer;
      },
      isAtComputer: async () => isAtComputer,
      isWatching: (phone) => watching.has(phone),
      isUnread: async () => isUnread,
      hasUpdates: async (_, types) => {
        const found = updates.some((type) => types[type]);
        await meanwhile?.();
        return found;
      },
    });
  });
  afterEach(async () => {
    news.stop();
    vi.useRealTimers();
    await db.close();
  });

  /** Time passes, and what the database then answers is dealt with. */
  async function pass(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    for (let turns = 0; turns < 20; turns++) await new Promise((done) => setImmediate(done));
  }

  it('wakes a phone once for what happens together, and tells it until it has shown it', async () => {
    await news.take(notice('approval:1'));
    await news.take(notice('task:1', 'finished'));
    await vi.waitFor(async () => {
      await pass(2 * SECOND);
      expect(woken).toEqual([KEY]);
    });
    expect(await ids()).toEqual(['approval:1', 'task:1']);
    // Its answer may have been lost.
    expect(await ids()).toEqual(['approval:1', 'task:1']);
    await show();
    expect(await ids()).toEqual([]);
    await pass(60 * MINUTE);
    expect(woken).toHaveLength(1);
  });

  it('takes back what is over, whether the phone has shown it or only asked', async () => {
    await news.take(notice('approval:1'));
    const [first] = await show();
    for (const id of ['approval:2', 'approval:3']) await news.take(notice(id));
    const [second, third] = (await news.news(PHONE)).notices.map(({ id }) => id);
    await news.take(over('approval:1'));
    await news.take(over('approval:2'));
    expect(await news.news(PHONE)).toMatchObject({
      notices: [{ id: third }],
      withdrawn: expect.arrayContaining([first, second]),
    });
    // It says only now that it has shown the second one, which is over.
    news.told(PHONE, { shown: [String(second), String(third)], withdrawn: [String(first)] });
    expect(await news.news(PHONE)).toEqual({ notices: [], withdrawn: [second] });
    news.told(PHONE, { shown: [], withdrawn: [String(second)] });
    expect(await news.news(PHONE)).toEqual({ notices: [], withdrawn: [] });
  });

  it('tells a second question of the same task as another one', async () => {
    await news.take(notice('question:1'));
    const [first] = await show();
    // The same again is no news.
    await news.take(notice('question:1'));
    expect(await show()).toEqual([first]);
    await news.take(over('question:1'));
    expect(await withdrawn()).toEqual([first]);
    await news.take(notice('question:1'));
    news.told(PHONE, { shown: [], withdrawn: [String(first)] });
    const [second] = await show();
    expect(second).toMatch(/^question:1:/);
    expect(second).not.toBe(first);
    expect(await withdrawn()).toEqual([]);
  });

  it('replaces a chat’s updates with the later ones, also once the phone has shown them', async () => {
    const about = `chat:${CHAT}`;
    await news.take(notice(about, 'scheduled'));
    const [first] = await show();
    await news.take({ ...notice(about, 'scheduled'), body: '2 new updates', quiet: true });
    expect((await news.news(PHONE)).notices).toMatchObject([
      { id: first, body: '2 new updates', quiet: true },
    ]);
  });

  it('still tells of an update that came between the phone’s asking and its answer', async () => {
    const about = `chat:${CHAT}`;
    await news.take(notice(about, 'scheduled'));
    const [first] = (await news.news(PHONE)).notices.map(({ id }) => id);
    await news.take({ ...notice(about, 'scheduled'), body: '2 new updates' });
    // Asked again before the first answer arrives, and this time what it is told gets lost.
    await news.news(PHONE);
    news.told(PHONE, { shown: [String(first)], withdrawn: [] });
    expect((await news.news(PHONE)).notices).toMatchObject([{ id: first, body: '2 new updates' }]);
    news.told(PHONE, { shown: [String(first)], withdrawn: [] });
    expect((await news.news(PHONE)).notices).toEqual([]);
  });

  it('takes back one the phone may show, though a later one replaced it', async () => {
    await news.take(notice('approval:1'));
    const [first] = (await news.news(PHONE)).notices.map(({ id }) => id);
    await news.take(notice('approval:1'));
    await news.take(over('approval:1'));
    expect(await news.news(PHONE)).toEqual({ notices: [], withdrawn: [first] });
  });

  it.each(['before', 'after'])(
    'alerts for the first update after the chat was read, if the phone says %s the next that it showed the one before',
    async (when) => {
      const update = notice(`chat:${CHAT}`, 'scheduled');
      await news.take(update);
      const [first] = (await news.news(PHONE)).notices.map(({ id }) => id);
      // The chat is read, and the next update alerts anew.
      await news.take({ ...update, body: 'Second' });
      const tell = () => news.told(PHONE, { shown: [String(first)], withdrawn: [] });
      if (when === 'before') tell();
      await news.take({ ...update, body: '2 new updates', quiet: true });
      if (when === 'after') tell();
      expect((await news.news(PHONE)).notices).toMatchObject([
        { id: first, body: '2 new updates', quiet: false },
      ]);
      tell();
      expect((await news.news(PHONE)).notices).toEqual([]);
    },
  );

  it('keeps an update that comes while it looks whether the one before was read', async () => {
    const update = notice(`chat:${CHAT}`, 'scheduled');
    await news.take(update);
    updates = [];
    meanwhile = async () => {
      meanwhile = undefined;
      await news.take({ ...update, body: 'Second' });
    };
    await news.news(PHONE);
    updates = ['scheduled'];
    expect((await news.news(PHONE)).notices).toMatchObject([{ body: 'Second' }]);
  });

  it('says it by the types that each phone wants', async () => {
    await store.pair(OTHER, new Uint8Array(32));
    await store.setWakeKey(OTHER, 'o'.repeat(43));
    await store.setNotify(PHONE, { types: { ...ALL, finished: false } });
    const all = notice(`chat:${CHAT}`, 'scheduled');
    await news.take(all, async (types) => ({ ...all, body: types.finished ? '2' : '1' }));
    expect((await news.news(PHONE)).notices).toMatchObject([{ body: '1' }]);
    expect((await news.news(OTHER)).notices).toMatchObject([{ body: '2' }]);
  });

  it('leaves out what was read after the phone was woken', async () => {
    await news.take(notice('task:1', 'error'));
    await news.take(notice(`chat:${CHAT}`, 'finished'));
    await vi.waitFor(async () => {
      await pass(2 * SECOND);
      expect(woken).toEqual([KEY]);
    });
    // Read, then marked unread by a run that found nothing new: no update is left to tell.
    updates = [];
    expect(await ids()).toEqual(['task:1']);
    isUnread = false;
    expect(await ids()).toEqual([]);
  });

  it('leaves out what was read, though an update the phone doesn’t want came since', async () => {
    await store.setNotify(PHONE, { types: { ...ALL, scheduled: false } });
    await news.take(notice(`chat:${CHAT}`, 'finished'));
    updates = ['scheduled'];
    expect(await ids()).toEqual([]);
  });

  it('still alerts when the next update replaced a first one the phone never got', async () => {
    const about = `chat:${CHAT}`;
    const next = { ...notice(about, 'scheduled'), body: '2 new updates', quiet: true };
    await news.take(notice(about, 'scheduled'));
    await news.take(next);
    expect((await news.news(PHONE)).notices).toMatchObject([{ body: next.body, quiet: false }]);
    await news.take(next);
    expect((await news.news(PHONE)).notices).toMatchObject([{ body: next.body, quiet: true }]);
  });

  it('doesn’t wake a phone for what was over at once', async () => {
    await news.take(notice('approval:1'));
    await news.take(over('approval:1'));
    await pass(MINUTE);
    expect(woken).toEqual([]);
    expect(await news.news(PHONE)).toEqual({ notices: [], withdrawn: [] });
  });

  it('tells each phone only what it wants, and only one that can be woken', async () => {
    await store.pair(OTHER, new Uint8Array(32));
    await store.setNotify(PHONE, { types: { ...ALL, finished: false } });
    await news.take(notice('task:1', 'finished'));
    await news.take(notice('task:2', 'error'));
    expect(await ids()).toEqual(['task:2']);
    expect(await ids(OTHER)).toEqual([]);
    await store.setWakeKey(OTHER, 'o'.repeat(43));
    await news.take(notice('task:3', 'finished'));
    expect(await ids(OTHER)).toEqual(['task:3']);
    expect(await store.notify(PHONE)).toEqual({ types: { ...ALL, finished: false } });
    expect(await store.notify(OTHER)).toEqual({ types: ALL });
  });

  it('leaves a phone alone that has the app open, until it hasn’t', async () => {
    watching.add(PHONE);
    await news.take(notice('approval:1'));
    await pass(5 * MINUTE);
    expect(woken).toEqual([]);
    watching.clear();
    await vi.waitFor(async () => {
      await pass(MINUTE);
      expect(woken).toEqual([KEY]);
    });
    expect(await ids()).toEqual(['approval:1']);
  });

  it('is quiet while the user is at the computer, and leaves out what they read there', async () => {
    isAtComputer = true;
    await news.take(notice('approval:1'));
    await news.take(notice('task:1', 'finished'));
    await pass(5 * MINUTE);
    expect(woken).toEqual([]);
    isAtComputer = false;
    isUnread = false;
    await vi.waitFor(async () => {
      await pass(MINUTE);
      expect(woken).toEqual([KEY]);
    });
    expect(await ids()).toEqual(['approval:1']);
  });

  it('tries again ever less often while the relay can’t be reached', async () => {
    answer = 'unreachable';
    await news.take(notice('approval:1'));
    await vi.waitFor(async () => {
      await pass(SECOND);
      expect(woken).toHaveLength(1);
    });
    answer = 'failed';
    await vi.waitFor(async () => {
      await pass(MINUTE);
      expect(woken).toHaveLength(2);
    });
    await pass(MINUTE);
    expect(woken).toHaveLength(2);
    answer = 'sent';
    await vi.waitFor(async () => {
      await pass(MINUTE);
      expect(woken).toHaveLength(3);
    });
    await pass(60 * MINUTE);
    expect(woken).toHaveLength(3);
  });

  it('forgets a key that no phone has any more', async () => {
    answer = 'gone';
    await news.take(notice('approval:1'));
    await vi.waitFor(async () => {
      await pass(SECOND);
      expect(await store.wakeable()).toEqual([]);
    });
    expect(await store.isPaired(PHONE)).toBe(true);
    expect(await ids()).toEqual([]);
  });

  it('keeps a key that the phone gives while the old one is refused, and tries it', async () => {
    const { promise, resolve } = Promise.withResolvers<WakeResult>();
    pending = promise;
    await news.take(notice('approval:1'));
    await vi.waitFor(async () => {
      await pass(SECOND);
      expect(woken).toEqual([KEY]);
    });
    await store.setWakeKey(PHONE, 'n'.repeat(43));
    pending = undefined;
    resolve('gone');
    await vi.waitFor(async () => {
      await pass(MINUTE);
      expect(woken).toEqual([KEY, 'n'.repeat(43)]);
    });
    expect(await ids()).toEqual(['approval:1']);
  });

  it('drops news after a day, and keeps only the latest', async () => {
    isAtComputer = true;
    await news.take(notice('approval:old'));
    await pass(25 * 60 * MINUTE);
    for (let n = 0; n < 60; n++) await news.take(notice(`approval:${n}`));
    expect(await ids()).toHaveLength(50);
    expect((await ids()).at(-1)).toBe('approval:59');
    expect(await ids()).not.toContain('approval:old');
  });

  it('keeps one key for each phone in the vault, and none once it is unpaired', async () => {
    const before = await secrets();
    await store.setWakeKey(PHONE, 'n'.repeat(43));
    expect(await secrets()).toBe(before);
    expect((await store.wakeKey(PHONE))?.key).toBe('n'.repeat(43));
    // Pairing again leaves it as it was.
    await store.pair(PHONE, new Uint8Array(32).fill(1));
    expect((await store.wakeKey(PHONE))?.key).toBe('n'.repeat(43));
    await store.forget(PHONE);
    expect(await secrets()).toBe(before - 2);
    // One that arrives after that is nobody's.
    await store.setWakeKey(PHONE, KEY);
    expect(await secrets()).toBe(before - 2);
  });

  it('leaves no key behind when two things happen at once', async () => {
    const before = await secrets();
    for (let count = 0; count < 10; count++) {
      await Promise.all([
        store.setWakeKey(PHONE, KEY),
        store.setWakeKey(PHONE, 'n'.repeat(43)),
        store.pair(PHONE, new Uint8Array(32)),
      ]);
    }
    expect(await secrets()).toBe(before);
    for (let count = 0; count < 10; count++) {
      await store.pair(PHONE, new Uint8Array(32));
      await Promise.all([store.setWakeKey(PHONE, KEY), store.forget(PHONE)]);
    }
    expect(await secrets()).toBe(before - 2);
  });
});

it('asks the relay with nothing but the key', async () => {
  const asked: { url?: string; body: string }[] = [];
  let status = 204;
  const relay = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    asked.push({ url: request.url, body });
    response.writeHead(status, status === 302 ? { location: 'https://example.com' } : {}).end();
  });
  await new Promise<void>((done) => relay.listen(0, '127.0.0.1', done));
  const wake = wakeThrough(`http://127.0.0.1:${(relay.address() as AddressInfo).port}`);
  expect(await wake(KEY)).toBe('sent');
  expect(asked).toEqual([{ url: '/v1/push/wake', body: JSON.stringify({ key: KEY }) }]);
  for (const [answer, result] of [
    [404, 'gone'],
    [429, 'failed'],
    [502, 'failed'],
  ] as const) {
    status = answer;
    expect(await wake(KEY)).toBe(result);
  }
  status = 302;
  await expect(wake(KEY)).rejects.toThrow();
  relay.close();
});

it('takes the user for present only at an unlocked screen, a moment after they touched it', () => {
  const locked = (is: string) => `+-o Root  <class IORegistryEntry>\n  "IOConsoleLocked" = ${is}`;
  const idle = (seconds: number) => `    "HIDIdleTime" = ${seconds * 1e9}\n`;
  expect(isActive(locked('No'), idle(30))).toBe(true);
  expect(isActive(locked('No'), idle(150))).toBe(false);
  expect(isActive(locked('Yes'), idle(1))).toBe(false);
  expect(isActive(locked('No'), '')).toBe(false);
});
