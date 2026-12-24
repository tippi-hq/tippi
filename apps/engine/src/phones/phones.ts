import { randomUUID } from 'node:crypto';
import type { PairingCodes, PairingState, PhonesStatus, ShowCodes } from '@tippi/protocol';
import type { EngineEvents } from '../events.js';
import { log } from '../log.js';
import { cleanName, decodeMessage, encodeMessage } from './device-messages.js';
import { type Answerer, LinkRequests } from './link-requests.js';
import { PhoneError } from './phone-error.js';
import type { PhoneStore } from './phone-store.js';
import { codeOf, type RelayClient, type RelayLink } from './relay-client.js';
import { RelayConnection } from './relay-connection.js';

const CODES_LAST_MS = 5 * 60_000;
/** A little over the 15 seconds the client gives it, in case the client never says how it ended. */
const PAIRING_TAKES_MS = 20_000;
const TRY_AGAIN_MS = 5000;

export interface PhonesDeps {
  store: PhoneStore;
  client: RelayClient;
  events: EngineEvents;
  tenantId: string;
  machineName(): Promise<string>;
  /** Called when a phone isn't paired any more. */
  onLeft?(id: string): void;
}

/**
 * The phones paired with this engine, and its connection to the relay that links them (RLY-1,
 * RLY-5). It connects only while a phone is paired or a code is showing: without either, tippi
 * never contacts the relay.
 */
export class Phones {
  readonly #connection: RelayConnection;
  #pairing: PairingState = 'idle';
  #pairingTimer: ReturnType<typeof setTimeout> | undefined;
  /** The device that used a code last. */
  #usedBy: string | undefined;
  /** Which codes `#pairing` is about: another window may still show older ones. */
  #showing: string | null = null;
  #stopped = false;
  #answer: Answerer | undefined;
  /** What phones have asked for over the latest connection. */
  #requests: LinkRequests | undefined;
  /** The user's actions, one at a time: each may end the connection the next one needs. */
  #lastAction: Promise<unknown> = Promise.resolve();
  /** Status events, one at a time: a slow read must not send an old list after a newer one. */
  #lastEvent: Promise<void> = Promise.resolve();

  constructor(private readonly deps: PhonesDeps) {
    this.#connection = new RelayConnection({
      open: (onClosed) => this.#open(onClosed),
      onSignedIn: (link) => {
        void this.#changed();
        this.#catchUp(link);
      },
      onLost: () => {
        if (this.#pairing === 'waiting') this.#setPairing('lost');
        else void this.#changed();
        this.#inBackground(() => this.#pairingFailed());
      },
      retry: () =>
        this.#inBackground(async () => {
          try {
            if (!(await this.#isNeeded())) return;
          } catch (error) {
            log.error('phones.retry_failed', error);
            return this.#connection.connectLater();
          }
          // What goes wrong is logged, and the next try set, where the connection ends.
          this.#connection.connect().catch(() => undefined);
        }),
    });
  }

  /** What answers the phones' requests. The HTTP server sets it before the engine starts. */
  answerWith(answer: Answerer): void {
    this.#answer = answer;
  }

  /** Whether a phone has the app open. */
  isWatching(id: string): boolean {
    return this.#requests?.getsEvents(id) ?? false;
  }

  /** Connects soon, if there are phones to wait for. */
  start(): void {
    this.#connection.connectLater();
  }

  stop(): void {
    this.#stopped = true;
    this.#setPairing('idle');
    this.#connection.stop();
  }

  async status(): Promise<PhonesStatus> {
    const [relayUrl, phones] = await Promise.all([
      this.deps.store.relayUrl(),
      this.deps.store.list(),
    ]);
    return {
      relayUrl,
      connected: this.#connection.isSignedIn,
      pairing: this.#pairing,
      showing: this.#showing,
      phones,
    };
  }

  /** Makes new codes to show, and ends the ones before. Only when the user asks (RLY-5). */
  showCodes(show: ShowCodes): Promise<PairingCodes> {
    return this.#act(async () => {
      try {
        const link = await this.#connection.connect();
        await this.#cancelPairing();
        // Not once a phone can use a code: one that left and pairs again would be unpaired.
        await this.#tellLeaving(link);
        const codes = await this.#makeCodes(link, show);
        this.#showing = randomUUID();
        this.#setPairing('waiting', CODES_LAST_MS);
        return { ...codes, showing: this.#showing };
      } catch (error) {
        // The first code may work already, though nobody will see it.
        await this.#cancelPairing();
        this.#setPairing('idle');
        await this.#disconnectIfUnused();
        throw unreachable(error);
      }
    });
  }

  /** The codes are off the screen, so they stop working, also for a phone that is still pairing. */
  hideCodes(): Promise<void> {
    return this.#act(async () => {
      await this.#cancelPairing();
      this.#setPairing('idle');
      await this.#disconnectIfUnused();
    });
  }

  /** Ends a pairing. It is over here at once. The phone hears of it as soon as the relay answers. */
  async unpair(id: string): Promise<void> {
    // Not one of the actions that take turns: one may be waiting for the relay.
    if (!(await this.deps.store.isPaired(id))) {
      throw new PhoneError('not-found', 'That phone isn’t paired');
    }
    await this.#leave(id);
    void this.#changed();
    this.#inBackground(async () => {
      await this.#tellLeaving(await this.#connection.signedIn());
      await this.#disconnectIfUnused();
    });
  }

  /** Moves to another relay. Its phones can't follow, so they have to pair again (RLY-5). */
  setRelay(url: string): Promise<void> {
    return this.#act(async () => {
      if (url === (await this.deps.store.relayUrl())) return;
      // First, or a device could finish pairing unseen while the others are unpaired.
      await this.#cancelPairing();
      for (const phone of await this.deps.store.list()) await this.#leave(phone.id);
      await this.#tellLeaving(await this.#connection.signedIn());
      this.#connection.close();
      await this.deps.store.setRelayUrl(url);
      this.#setPairing('idle');
    });
  }

  #act<T>(action: () => Promise<T>): Promise<T> {
    const done = this.#lastAction.then(() => {
      if (this.#stopped) throw new PhoneError('relay-unreachable', 'tippi is stopping');
      return action();
    });
    // A failure belongs to whoever asked. The next action starts afresh.
    this.#lastAction = done.catch(() => undefined);
    return done;
  }

  /** Work nobody is waiting for. It ends with the engine, whose database is then closed. */
  #inBackground(action: () => Promise<void>): void {
    this.#act(action).catch((error: unknown) => {
      if (!this.#stopped) log.error('phones.background_failed', error);
    });
  }

  async #makeCodes(
    link: RelayLink,
    { typed }: ShowCodes,
  ): Promise<Pick<PairingCodes, 'scan' | 'typed'>> {
    const make = async (on: RelayLink) => ({
      scan: await on.createPairingCode(),
      typed: typed ? await on.createTypedCode() : null,
    });
    try {
      return await make(link);
    } catch (error) {
      if (codeOf(error) !== 'too_many_invites') throw error;
    }
    // The relay counts withdrawn codes too, until they expire or the connection ends.
    this.#connection.close();
    return make(await this.#connection.connect());
  }

  /** Ends the codes, and any pairing they started: nobody who used one can still get in. */
  async #cancelPairing(): Promise<void> {
    const link = await this.#connection.signedIn();
    try {
      await link?.cancelPairing();
    } catch (error) {
      // Without its connection, no pairing can finish.
      log.warn('phones.cancel_failed', { reason: codeOf(error) });
      link?.close();
    }
  }

  /**
   * Says that a used code led nowhere, once that is certain. A phone that was pairing again loses its
   * old pairing too, as it does on the phone.
   */
  async #pairingFailed(): Promise<void> {
    if (this.#pairing !== 'used') return;
    try {
      if (this.#usedBy && (await this.deps.store.isPaired(this.#usedBy))) {
        await this.#leave(this.#usedBy);
        await this.#tellLeaving(await this.#connection.signedIn());
      }
    } catch (error) {
      // Its old pairing may still be there, so this can't say yet that it isn't paired.
      log.error('phones.pairing_not_ended', error);
      if (this.#pairing === 'used') this.#setPairing('used', TRY_AGAIN_MS);
      return;
    }
    if (this.#pairing === 'used') this.#setPairing('failed');
  }

  /** Ends a pairing here, with all that the phone still waits for. */
  async #leave(id: string): Promise<void> {
    await this.deps.store.leave(id);
    this.#requests?.end(id);
    this.deps.onLeft?.(id);
  }

  /** Tells the relay about phones unpaired here, which passes it on to them. */
  async #tellLeaving(link: RelayLink | undefined): Promise<void> {
    if (!link) return;
    for (const id of await this.deps.store.leaving()) {
      try {
        await link.unpair(id);
      } catch (error) {
        const reason = codeOf(error);
        // Unless the phone unpaired by itself meanwhile, the next connection tells it instead.
        if (reason !== 'not_paired') {
          log.warn('phones.unpair_not_told', { reason });
          return link.close();
        }
      }
      await this.deps.store.left(id);
    }
  }

  async #open(onClosed: () => void): Promise<RelayLink> {
    const { store, client } = this.deps;
    const identity = await store.identity(() => client.createIdentity());
    const relayUrl = await store.relayUrl();
    const requests = new LinkRequests({
      answer: async (request, signal) => {
        if (!this.#answer) throw new Error('The engine is still starting');
        return this.#answer(request, signal);
      },
      send: (peer, message) => link.send(peer, encodeMessage(message)),
    });
    this.#requests = requests;
    let lastMessage: Promise<unknown> = Promise.resolve();
    const link: RelayLink = await client.connect(identity, {
      relayUrl,
      peers: {
        get: (peer) => store.secret(peer),
        set: (peer, secret) => store.pair(peer, secret),
        delete: async (peer) => {
          requests.end(peer);
          await store.forget(peer);
          this.deps.onLeft?.(peer);
          void this.#changed();
        },
      },
      // One after another, or the parts of a request could change places while the database answers.
      onMessage: (peer, message) => {
        const received = lastMessage.then(() => this.#receive(requests, peer, message));
        lastMessage = received.catch(() => undefined);
        return received;
      },
      onCodeUsed: (peer) => {
        // One phone at a time: the other code on screen would let a second one in.
        link.withdrawCodes();
        this.#usedBy = peer;
        this.#setPairing('used', PAIRING_TAKES_MS);
      },
      onPairingFailed: (peer) => {
        if (peer === this.#usedBy) this.#inBackground(() => this.#pairingFailed());
      },
      onPaired: (peer) => {
        this.#setPairing('paired');
        void this.#greet(link, peer);
      },
      onUnpaired: (peer) => {
        // A phone that gives up halfway unpairs, so there is no need to wait for the time to run out.
        // It can also give up at the last step, when this side has finished.
        const wasPairing = this.#pairing === 'used' || this.#pairing === 'paired';
        if (wasPairing && peer === this.#usedBy) this.#setPairing('failed');
        this.#phoneLeft();
      },
      onClosed: () => {
        requests.end();
        onClosed();
      },
    });
    return link;
  }

  async #isNeeded(): Promise<boolean> {
    if (this.#pairing === 'waiting' || this.#pairing === 'used') return true;
    const [phones, leaving] = await Promise.all([
      this.deps.store.list(),
      this.deps.store.leaving(),
    ]);
    return phones.length > 0 || leaving.length > 0;
  }

  async #disconnectIfUnused(): Promise<void> {
    if (await this.#isNeeded()) return;
    this.#connection.close();
    await this.#changed();
  }

  async #receive(requests: LinkRequests, peer: string, bytes: Uint8Array): Promise<void> {
    const message = decodeMessage(bytes);
    // Only the engine sends answers.
    if (!message || message.type === 'response') return;
    if (message.type !== 'name') {
      // It may have been unpaired here while this was on its way.
      if (await this.deps.store.isPaired(peer)) requests.receive(peer, message);
      return;
    }
    const name = cleanName(message.name);
    if (!name) return;
    await this.deps.store.rename(peer, name);
    await this.#changed();
  }

  /** What waited for a connection: who has left, and this computer's name for everyone else. */
  #catchUp(link: RelayLink): void {
    this.#inBackground(async () => {
      await this.#tellLeaving(link);
      await this.#disconnectIfUnused();
      // Not waited for: a phone that doesn't answer would hold up what the user does next.
      for (const phone of await this.deps.store.list()) void this.#greet(link, phone.id);
    });
  }

  /** Tells a phone what this computer is called. */
  async #greet(link: RelayLink, peer: string): Promise<void> {
    try {
      const name = cleanName(await this.deps.machineName()) ?? 'tippi';
      await link.send(peer, encodeMessage({ type: 'name', name }));
    } catch (error) {
      const reason = codeOf(error);
      // Most phones are asleep. They hear the name the next time both are connected.
      if (reason !== 'not_paired') return log.info('phones.not_greeted', { reason });
      // It unpaired while this engine was away.
      this.#inBackground(() => this.deps.store.forget(peer));
      this.#phoneLeft();
    }
  }

  #phoneLeft(): void {
    this.#inBackground(async () => {
      await this.#changed();
      await this.#disconnectIfUnused();
    });
  }

  /** After `lastsMs`, codes nobody used have expired, and a pairing under way has failed. */
  #setPairing(state: PairingState, lastsMs?: number): void {
    clearTimeout(this.#pairingTimer);
    this.#pairingTimer = undefined;
    this.#pairing = state;
    if (lastsMs !== undefined) {
      const timer = setTimeout(() => {
        this.#inBackground(async () => {
          if (this.#pairingTimer !== timer) return;
          // Ended first, so nobody gets in after the user reads that they didn't.
          await this.#cancelPairing();
          await this.#pairingFailed();
          if (this.#pairingTimer === timer) this.#setPairing('expired');
          await this.#disconnectIfUnused();
        });
      }, lastsMs);
      timer.unref();
      this.#pairingTimer = timer;
    }
    void this.#changed();
  }

  #changed(): Promise<void> {
    this.#lastEvent = this.#lastEvent.then(() => this.#sendStatus());
    return this.#lastEvent;
  }

  async #sendStatus(): Promise<void> {
    if (this.#stopped) return;
    try {
      const status = await this.status();
      // It may have stopped during the read.
      if (this.#stopped) return;
      const { events, tenantId } = this.deps;
      events.emit({ tenantId, event: { type: 'phones', status } });
    } catch (error) {
      if (!this.#stopped) log.error('phones.status_failed', error);
    }
  }
}

function unreachable(error: unknown): unknown {
  const reason = codeOf(error);
  if (reason === undefined) return error;
  return new PhoneError('relay-unreachable', 'tippi can’t reach the relay', { cause: error });
}
