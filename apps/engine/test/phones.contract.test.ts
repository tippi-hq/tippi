import { DEFAULT_RELAY_URL, type PhonesStatus, type ServerEvent } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemClock } from '../src/clock.js';
import type { Db } from '../src/db/database.js';
import { EngineEvents } from '../src/events.js';
import { PhoneStore } from '../src/phones/phone-store.js';
import { Phones } from '../src/phones/phones.js';
import { memoryKeychain } from '../src/secrets/keychain.js';
import { Vault } from '../src/secrets/vault.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { type FakeLink, fakeRelay } from './fake-relay.js';

const TENANT = 'tenant';
const PHONE = 'a'.repeat(43);
const OTHER = 'b'.repeat(43);
const MINUTE = 60_000;
const BOTH = { typed: true };
const SCAN_ONLY = { typed: false };

describe.each(DATABASE_KINDS)('phones (%s)', (kind) => {
  let db: Db;
  let store: PhoneStore;
  let relay: ReturnType<typeof fakeRelay>;
  let phones: Phones;
  const running: Phones[] = [];
  /** Every status the engine sent to the app. */
  let sent: PhonesStatus[];

  /** The engine starting again on the same database. */
  function start(): Phones {
    const events = new EngineEvents();
    events.subscribe(({ event }: { event: ServerEvent }) => {
      if (event.type === 'phones') sent.push(event.status);
    });
    const each = new Phones({
      store,
      client: relay.client,
      events,
      tenantId: TENANT,
      machineName: async () => 'Studio Mac',
    });
    running.push(each);
    return each;
  }

  const link = (index = -1): FakeLink => {
    const found = relay.links.at(index);
    if (!found) throw new Error('The engine has not connected');
    return found;
  };

  const pairing = async () => (await phones.status()).pairing;
  const ids = async () => (await phones.status()).phones.map((phone) => phone.id);

  /** A device uses a new code, and hasn't finished. */
  async function using(id: string): Promise<void> {
    const { scan } = await phones.showCodes(BOTH);
    expect(link().use(id, scan)).toBe(true);
  }

  async function paired(...ids: string[]): Promise<void> {
    for (const id of ids) {
      await using(id);
      expect(await link().finish(id)).toBe(true);
    }
    // A phone may hear the name twice: when it pairs, and with the others when the engine connects.
    await vi.waitFor(() => expect(link().sent.length).toBeGreaterThanOrEqual(ids.length));
  }

  /** The app is told at once, not only when the engine next connects, half a second later or more. */
  const toldOf = (...expected: string[]) =>
    vi.waitFor(() => expect(sent.at(-1)?.phones.map((phone) => phone.id)).toEqual(expected), 300);

  const secretsKept = async () =>
    (await db.kysely.selectFrom('secrets').selectAll().execute()).length;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    db = await freshDatabase(kind);
    const vault = new Vault(db, memoryKeychain(), 'test', systemClock);
    store = new PhoneStore(db, vault, systemClock, TENANT);
    relay = fakeRelay();
    sent = [];
    phones = start();
  });

  afterEach(async () => {
    for (const each of running.splice(0)) each.stop();
    // Lets what the stop interrupted finish with the database.
    await vi.advanceTimersByTimeAsync(100);
    vi.useRealTimers();
    vi.restoreAllMocks();
    await db.close();
  });

  it('never contacts the relay until the user shows a code', async () => {
    phones.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(relay.identities).toEqual([]);
    expect(await phones.status()).toEqual({
      relayUrl: DEFAULT_RELAY_URL,
      connected: false,
      pairing: 'idle',
      showing: null,
      phones: [],
    });
  });

  it('pairs a phone, tells it this computer’s name, and learns the phone’s', async () => {
    const codes = await phones.showCodes(BOTH);
    expect(codes).toMatchObject({ scan: 'tippi://pair?code=1', typed: 'KQOMX-WITPB' });
    const { showing } = codes;
    expect(await phones.status()).toMatchObject({ connected: true, pairing: 'waiting', showing });
    await vi.waitFor(() => expect(sent.at(-1)?.pairing).toBe('waiting'));

    link().use(PHONE, codes.scan);
    await link().finish(PHONE);
    await link().hear(PHONE, { type: 'name', name: 'Sam’s iPhone' });

    expect(await phones.status()).toMatchObject({
      pairing: 'paired',
      phones: [{ id: PHONE, name: 'Sam’s iPhone' }],
    });
    await vi.waitFor(() =>
      expect(link().sent).toContainEqual({
        peer: PHONE,
        message: { type: 'name', name: 'Studio Mac' },
      }),
    );
    await vi.waitFor(() => expect(sent.at(-1)?.pairing).toBe('paired'));
  });

  it('keeps the shared secret in the vault, never in the phones table', async () => {
    await paired(PHONE);
    const secret = Buffer.alloc(32, 7);
    expect(await store.secret(PHONE)).toEqual(new Uint8Array(secret));
    const rows = [
      ...(await db.kysely.selectFrom('phones').selectAll().execute()),
      ...(await db.kysely.selectFrom('settings').selectAll().execute()),
      ...(await db.kysely.selectFrom('secrets').selectAll().execute()),
    ];
    expect(JSON.stringify(rows)).not.toContain(secret.toString('base64url'));
    expect(JSON.stringify(rows)).not.toContain('identity 1');
  });

  it('lets in one phone per showing, whichever code it uses', async () => {
    const { scan, typed } = await phones.showCodes(BOTH);
    expect(link().use(PHONE, typed)).toBe(true);
    expect(link().use(OTHER, scan)).toBe(false);
  });

  it('makes no code to type when only the QR code is asked for', async () => {
    const before = await phones.showCodes(BOTH);
    const { scan, typed } = await phones.showCodes(SCAN_ONLY);
    expect(typed).toBeNull();
    expect(link().codes).toBe(3);
    // The typed code from before is no way to end this one.
    expect(link().use(OTHER, before.typed)).toBe(false);
    expect(await pairing()).toBe('waiting');
    expect(link().use(PHONE, scan)).toBe(true);
  });

  it('ends the codes when they leave the screen, and then leaves the relay', async () => {
    await paired(OTHER);
    const { scan, typed } = await phones.showCodes(BOTH);
    await phones.hideCodes();
    expect([link().use(PHONE, scan), link().use(PHONE, typed)]).toEqual([false, false]);
    expect(await phones.status()).toMatchObject({ connected: true, pairing: 'idle' });

    await phones.unpair(OTHER);
    await phones.showCodes(BOTH);
    await phones.hideCodes();
    expect(link().closed).toBe(true);
    expect(await phones.status()).toMatchObject({ connected: false, pairing: 'idle' });
  });

  it('ends the codes before when it shows new ones', async () => {
    const before = await phones.showCodes(BOTH);
    await phones.showCodes(BOTH);
    expect(link().use(PHONE, before.scan)).toBe(false);
    expect(link().use(PHONE, before.typed)).toBe(false);
  });

  describe('a device that used a code and hasn’t finished', () => {
    beforeEach(() => paired(OTHER));

    it.each([
      ['the user cancels', () => phones.hideCodes(), 'idle'],
      ['the user asks for new codes', () => phones.showCodes(BOTH), 'waiting'],
      ['its time runs out', () => vi.advanceTimersByTimeAsync(MINUTE), 'failed'],
      ['the relay changes', () => phones.setRelay('wss://relay.example.com'), 'idle'],
    ])('can’t get in any more once %s', async (_when, end, state) => {
      await using(PHONE);
      const used = link();
      await end();
      await vi.waitFor(async () => expect(await pairing()).toBe(state));
      expect(await used.finish(PHONE)).toBe(false);
      expect(await ids()).not.toContain(PHONE);
    });

    it('can’t get in either when the relay doesn’t answer that it is cancelled', async () => {
      await using(PHONE);
      link().refuse.cancel = 'timeout';
      await phones.hideCodes();
      expect(await link().finish(PHONE)).toBe(false);
      expect(await pairing()).toBe('idle');
    });

    it('has as long as the client gives it', async () => {
      await using(PHONE);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await link().finish(PHONE)).toBe(true);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(await pairing()).toBe('paired');
    });

    it('is reported as soon as the client gives up on it, and only then', async () => {
      await using(PHONE);
      await link().giveUp(OTHER);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pairing()).toBe('used');
      await link().giveUp(PHONE);
      await vi.waitFor(async () => expect(await pairing()).toBe('failed'), 1000);
    });

    it('is reported as soon as it gives up, or the connection drops', async () => {
      await using(PHONE);
      await link().leave(PHONE);
      expect(await pairing()).toBe('failed');

      await using(PHONE);
      link().close();
      await vi.waitFor(async () => expect(await pairing()).toBe('failed'));
    });

    it('is reported when it gives up at the very last step', async () => {
      await paired(PHONE);
      expect(await pairing()).toBe('paired');
      await link().leave(PHONE);
      expect(await pairing()).toBe('failed');
      expect(await ids()).toEqual([OTHER]);
    });

    it.each([
      ['its time runs out', () => vi.advanceTimersByTimeAsync(MINUTE)],
      ['the client gives up on it', () => link().giveUp(PHONE)],
      ['the connection drops', async () => link().close()],
      // The client only cancels pairings whose code is still valid.
      [
        'its code expires first',
        async () => {
          vi.spyOn(link(), 'cancelPairing').mockResolvedValue();
          await vi.advanceTimersByTimeAsync(MINUTE);
        },
      ],
    ])(
      'is really unpaired when it says so, even if it was paired before: %s',
      async (_when, end) => {
        await paired(PHONE);
        await using(PHONE);
        await end();
        await vi.waitFor(() => expect(sent.at(-1)?.pairing).toBe('failed'));
        expect(await ids()).toEqual([OTHER]);
        expect(await store.secret(PHONE)).toBeUndefined();
      },
    );

    it('is reported although its secret goes while the connection drops', async () => {
      await paired(PHONE);
      await using(PHONE);
      vi.spyOn(store, 'secret').mockRejectedValue(new Error('Secret not found'));
      link().close();
      await vi.waitFor(async () => expect(await pairing()).toBe('failed'));
    });

    it.each(['isPaired', 'leave'] as const)(
      'is reported a little later when the database fails for a moment: %s',
      async (call) => {
        await paired(PHONE);
        await using(PHONE);
        // The client's own part succeeds, so only the engine's is left to do.
        vi.spyOn(link(), 'cancelPairing').mockResolvedValue();
        const failing = vi.spyOn(store, call).mockRejectedValueOnce(new Error('disk is full'));
        await vi.advanceTimersByTimeAsync(21_000);
        await vi.waitFor(() => expect(failing).toHaveBeenCalled());
        expect(await pairing()).toBe('used');
        expect(await ids()).toContain(PHONE);
        await vi.advanceTimersByTimeAsync(6000);
        await vi.waitFor(() => expect(sent.at(-1)?.pairing).toBe('failed'));
        expect(await ids()).toEqual([OTHER]);
      },
    );

    it('isn’t taken for another phone that unpairs meanwhile', async () => {
      await using(PHONE);
      await link().leave(OTHER);
      expect(await pairing()).toBe('used');
    });
  });

  it('shows no codes, and lets nobody in, when one is used before both are made', async () => {
    await paired(OTHER);
    const used = link();
    used.beforeCode = async () => {
      if (used.codes === 3) used.use(PHONE, 'tippi://pair?code=3');
    };
    await expect(phones.showCodes(BOTH)).rejects.toMatchObject({ code: 'relay-unreachable' });
    expect(await used.finish(PHONE)).toBe(false);
    expect(await phones.status()).toMatchObject({ connected: true, pairing: 'idle' });
  });

  it('says which codes the state is about, when another window asks for new ones', async () => {
    const [first, second] = [await phones.showCodes(BOTH), await phones.showCodes(BOTH)];
    expect(first.showing).not.toBe(second.showing);
    expect((await phones.status()).showing).toBe(second.showing);
  });

  it('never makes new codes by itself when they expire or the connection drops', async () => {
    await phones.showCodes(BOTH);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await vi.waitFor(async () => expect(await pairing()).toBe('expired'));

    await phones.showCodes(BOTH);
    const made = link().codes;
    link().close();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect((await phones.status()).pairing).toBe('lost');
    expect(relay.links.reduce((sum, each) => sum + each.codes, 0)).toBe(2 + made);
  });

  it('leaves new codes alone when the ones before expire while they are being made', async () => {
    await phones.showCodes(BOTH);
    vi.spyOn(link(), 'cancelPairing').mockImplementationOnce(async () => {
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
    });
    const { scan } = await phones.showCodes(BOTH);
    // Waits its turn behind whatever the old codes' time running out started.
    await phones.setRelay(DEFAULT_RELAY_URL);
    expect(await pairing()).toBe('waiting');
    expect(link().use(PHONE, scan)).toBe(true);
  });

  it('starts a new connection when the relay counts too many codes', async () => {
    await phones.showCodes(BOTH);
    link().refuse.code = 'too_many_invites';
    expect(await phones.showCodes(BOTH)).toMatchObject({
      scan: 'tippi://pair?code=1',
      typed: 'KQOMX-WITPB',
    });
    expect(relay.links.map((each) => each.closed)).toEqual([true, false]);
    expect((await phones.status()).pairing).toBe('waiting');
  });

  it('still makes no code to type on that new connection when none was asked for', async () => {
    await phones.showCodes(BOTH);
    link().refuse.code = 'too_many_invites';
    expect((await phones.showCodes(SCAN_ONLY)).typed).toBeNull();
    expect(link().codes).toBe(1);
  });

  it('says when the relay can’t be reached, and can try again', async () => {
    relay.state.reachable = false;
    await expect(phones.showCodes(BOTH)).rejects.toMatchObject({ code: 'relay-unreachable' });
    expect(await phones.status()).toMatchObject({ connected: false, pairing: 'idle' });
    relay.state.reachable = true;
    await phones.showCodes(BOTH);
    expect((await phones.status()).connected).toBe(true);
  });

  it('connects again after a drop, and after a restart, as the same device', async () => {
    await paired(PHONE);
    link().close();
    relay.state.reachable = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    relay.state.reachable = true;
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(async () => expect((await phones.status()).connected).toBe(true));

    phones.stop();
    phones = start();
    phones.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(async () => expect((await phones.status()).connected).toBe(true));
    expect(new Set(relay.identities)).toEqual(new Set(['identity 1']));
  });

  it('never connects again after it stops, even if the relay answers late', async () => {
    const signedIn = Promise.withResolvers<void>();
    relay.state.signIn = () => signedIn.promise;
    const showing = expect(phones.showCodes(BOTH)).rejects.toMatchObject({
      code: 'relay-unreachable',
    });
    await vi.waitFor(() => expect(relay.identities).toHaveLength(1));
    phones.stop();
    // At once, though the relay hasn't answered: the app gives the engine 5 seconds to quit.
    await showing;
    signedIn.resolve();
    await vi.waitFor(() => expect(link().closed).toBe(true));
    await expect(phones.showCodes(BOTH)).rejects.toMatchObject({ code: 'relay-unreachable' });
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(relay.identities).toHaveLength(1);
  });

  it('does nothing more once it is stopped, even halfway through trying again', async () => {
    await paired(PHONE);
    const read = store.leaving.bind(store);
    vi.spyOn(store, 'leaving').mockImplementation(async () => {
      phones.stop();
      return read();
    });
    link().close();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(store.leaving).toHaveBeenCalled());
    await expect(phones.setRelay('wss://relay.example.com')).rejects.toThrow('stopping');
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(relay.identities).toHaveLength(1);
  });

  it('does one thing at a time', async () => {
    const [codes] = await Promise.all([phones.showCodes(BOTH), phones.hideCodes()]);
    expect(link().use(PHONE, codes.scan)).toBe(false);
    expect(await phones.status()).toMatchObject({ connected: false, pairing: 'idle' });
  });

  it('never sends an old list after a newer one', async () => {
    await paired(PHONE);
    const read = store.list.bind(store);
    vi.spyOn(store, 'list').mockImplementationOnce(async () => {
      const old = await read();
      await new Promise((resolve) => setTimeout(resolve, 200));
      return old;
    });
    const heard = link().hear(PHONE, { type: 'name', name: 'Sam’s iPhone' });
    await vi.waitFor(() => expect(store.list).toHaveBeenCalled());
    await phones.unpair(PHONE);
    await heard;
    await vi.waitFor(() => expect(sent.at(-1)?.phones).toEqual([]));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(sent.at(-1)?.phones).toEqual([]);
  });

  it('sends nothing after it stops, not even a list it was reading', async () => {
    await phones.showCodes(BOTH);
    await vi.waitFor(() => expect(sent.at(-1)?.pairing).toBe('waiting'));
    const answer = Promise.withResolvers<void>();
    const reading = vi.spyOn(store, 'list').mockImplementation(async () => {
      await answer.promise;
      return [];
    });
    link().close();
    await vi.waitFor(() => expect(reading).toHaveBeenCalled());
    const count = sent.length;
    reading.mockClear();
    phones.stop();
    answer.resolve();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(sent).toHaveLength(count);
    // The engine closes its database next.
    expect(reading).not.toHaveBeenCalled();
  });

  it('unpairs a phone on both sides, and leaves the relay with the last one', async () => {
    await paired(PHONE, OTHER);
    await phones.unpair(PHONE);
    await vi.waitFor(() => expect(link().unpaired).toEqual([PHONE]));
    expect(link().closed).toBe(false);
    await toldOf(OTHER);

    await phones.unpair(OTHER);
    await vi.waitFor(() => expect(link().closed).toBe(true));
    expect(await store.secret(OTHER)).toBeUndefined();
    expect(await secretsKept()).toBe(1);
    await expect(phones.unpair(OTHER)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('unpairs at once, however long the relay takes to answer', async () => {
    await paired(PHONE, OTHER);
    const answer = Promise.withResolvers<void>();
    link().beforeUnpair = () => answer.promise;
    await phones.unpair(PHONE);
    await toldOf(OTHER);
    await phones.unpair(OTHER);
    await toldOf();
    expect(link().unpaired).toEqual([]);
    answer.resolve();
    await vi.waitFor(() => expect(link().unpaired).toEqual([PHONE, OTHER]));
  });

  it('tells phones they were unpaired before any of them can pair again', async () => {
    await paired(PHONE, OTHER);
    relay.state.reachable = false;
    link().close();
    await phones.unpair(PHONE);
    await toldOf(OTHER);
    await phones.unpair(OTHER);
    relay.state.reachable = true;
    const { scan } = await phones.showCodes(BOTH);
    expect(link().unpaired).toEqual([PHONE, OTHER]);
    link().use(OTHER, scan);
    expect(await link().finish(OTHER)).toBe(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await ids()).toEqual([OTHER]);
  });

  it('lets no phone finish pairing while the relay changes', async () => {
    await paired(OTHER);
    await using(PHONE);
    const old = link();
    old.beforeUnpair = async () => {
      await old.finish(PHONE);
    };
    await phones.setRelay('wss://relay.example.com');
    expect(await ids()).toEqual([]);
  });

  it('doesn’t list a phone whose pairing couldn’t be kept', async () => {
    await paired(OTHER);
    await using(PHONE);
    const keep = store.pair.bind(store);
    vi.spyOn(store, 'pair').mockImplementationOnce(async (peer, secret) => {
      link().close();
      await vi.waitFor(() => expect(sent.at(-1)?.pairing).toBe('failed'));
      // Connected again, so that doesn't send the list later.
      await vi.advanceTimersByTimeAsync(MINUTE);
      await vi.waitFor(() => expect(relay.links).toHaveLength(2));
      await vi.waitFor(() => expect(link().sent).toHaveLength(1));
      await keep(peer, secret);
      // Something else sends the list, just then.
      await link().hear(OTHER, { type: 'name', name: 'Sam’s iPhone' });
      expect(sent.at(-1)?.phones).toHaveLength(2);
    });
    expect(await link().finish(PHONE)).toBe(false);
    await toldOf(OTHER);
  });

  it('keeps trying to connect when the database fails for a moment', async () => {
    await paired(PHONE);
    phones.stop();
    phones = start();
    for (const count of [2, 3]) {
      vi.spyOn(store, 'leaving').mockRejectedValueOnce(new Error('database is locked'));
      if (count === 2) phones.start();
      else link().close();
      await vi.advanceTimersByTimeAsync(MINUTE);
      await vi.waitFor(() => expect(relay.links).toHaveLength(count));
    }
  });

  it('tells a phone it was unpaired once the relay is back, even after a restart', async () => {
    await paired(PHONE);
    link().refuse.unpair = 'timeout';
    relay.state.reachable = false;
    await phones.unpair(PHONE);
    // A connection that doesn't answer is of no use, and a new one tells the phone.
    await vi.waitFor(() => expect(link().closed).toBe(true));
    expect((await phones.status()).phones).toEqual([]);
    expect(await store.secret(PHONE)).toBeUndefined();

    phones.stop();
    phones = start();
    relay.state.reachable = true;
    phones.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(link().unpaired).toEqual([PHONE]));
    await vi.waitFor(() => expect(link().closed).toBe(true));
    expect(await store.leaving()).toEqual([]);
  });

  it('doesn’t end a new pairing for an old one the relay never heard had ended', async () => {
    await paired(PHONE);
    relay.state.reachable = false;
    link().close();
    await phones.unpair(PHONE);
    expect(await store.leaving()).toEqual([PHONE]);
    await store.pair(PHONE, new Uint8Array(32));
    expect(await store.leaving()).toEqual([]);
  });

  it('drops a phone that unpaired, now or while this computer was away', async () => {
    await paired(PHONE, OTHER);
    await link().leave(PHONE);
    expect((await phones.status()).phones.map((phone) => phone.id)).toEqual([OTHER]);

    relay.client.connect = refusing(relay.client.connect, 'not_paired');
    link().close();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(async () => expect((await phones.status()).phones).toEqual([]));
  });

  it('ends every pairing when the relay changes, and uses the new one', async () => {
    await paired(PHONE);
    const old = link();
    await phones.setRelay('wss://relay.example.com');
    expect(old.unpaired).toEqual([PHONE]);
    expect(old.closed).toBe(true);
    expect(await phones.status()).toMatchObject({
      relayUrl: 'wss://relay.example.com',
      phones: [],
    });
    await phones.showCodes(BOTH);
    expect(link().options.relayUrl).toBe('wss://relay.example.com');
  });

  it('has nothing left to tell once the phone unpaired by itself, or the relay changed', async () => {
    await paired(PHONE, OTHER);
    link().refuse.unpair = 'not_paired';
    await phones.unpair(PHONE);
    await vi.waitFor(async () => expect(await store.leaving()).toEqual([]));
    expect(relay.links).toHaveLength(1);

    link().refuse.unpair = 'timeout';
    relay.state.reachable = false;
    await phones.setRelay('wss://relay.example.com');
    expect(await store.leaving()).toEqual([]);
  });

  it('keeps every phone that leaves at the same moment', async () => {
    const many = Array.from({ length: 5 }, (_, index) => `${index}`.repeat(43));
    await Promise.all(many.map((id) => store.leave(id)));
    expect((await store.leaving()).sort()).toEqual(many);
  });

  it('keeps the name of a phone that pairs again, and only its new secret', async () => {
    await paired(PHONE);
    await link().hear(PHONE, { type: 'name', name: 'Sam’s iPhone' });
    const before = await secretsKept();
    await using(PHONE);
    await link().finish(PHONE, new Uint8Array(32).fill(9));
    expect((await phones.status()).phones).toMatchObject([{ id: PHONE, name: 'Sam’s iPhone' }]);
    expect(await store.secret(PHONE)).toEqual(new Uint8Array(32).fill(9));
    expect(await secretsKept()).toBe(before);
  });

  it('knows nothing of another tenant’s phones', async () => {
    await paired(PHONE);
    const vault = new Vault(db, memoryKeychain(), 'test', systemClock);
    const theirs = new PhoneStore(db, vault, systemClock, 'someone else');
    expect(await theirs.list()).toEqual([]);
    expect(await theirs.secret(PHONE)).toBeUndefined();
  });

  it('keeps the phones when the relay is set to what it was', async () => {
    await paired(PHONE);
    await phones.setRelay(DEFAULT_RELAY_URL);
    expect((await phones.status()).phones).toHaveLength(1);
  });

  it.each([
    ['not JSON', '{'],
    ['a type it doesn’t know', { type: 'later', name: 'x' }],
    ['a name that isn’t text', { type: 'name', name: 7 }],
    ['an empty name', { type: 'name', name: ' \n\t' }],
  ])('ignores %s from a phone', async (_what, message) => {
    await paired(PHONE);
    await link().hear(PHONE, message);
    expect((await phones.status()).phones[0]?.name).toBeNull();
  });

  it('keeps a phone’s name to one short line', async () => {
    await paired(PHONE);
    await link().hear(PHONE, { type: 'name', name: `Sam\n\u202Eenohpi ${'x'.repeat(100)}` });
    const name = (await phones.status()).phones[0]?.name ?? '';
    expect(name).toMatch(/^Sam enohpi x+$/);
    expect(name).toHaveLength(64);
  });
});

/** Connections on which every phone turns out to have unpaired. */
function refusing(connect: ReturnType<typeof fakeRelay>['client']['connect'], code: string) {
  return async (...args: Parameters<typeof connect>) => {
    const link = (await connect(...args)) as FakeLink;
    link.refuse.send = code;
    return link;
  };
}
