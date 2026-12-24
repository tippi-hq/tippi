import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { log } from '../log.js';
import type { DeviceMessage } from './device-messages.js';
import { codeOf } from './relay-client.js';
import { Slots } from './slots.js';

const MB = 1024 * 1024;
const MAX_OPEN = 32;
const MAX_REQUEST_BYTES = MB;
export const MAX_ANSWER_BYTES = 10 * MB;
/** Parts on their way to one phone at once, so that a large answer can't hold up a small one. */
const PARTS_AT_ONCE = 8;
/** As base64, and even if it doesn't shrink, this leaves room for the headers in a 64 KB message. */
const PART_BYTES = 42_000;
const MAX_PARTS = 100;
const NEXT_PART_MS = 45_000;
const MAX_NOTES = 32;

/** An HTTP request in all but its wrapping. */
export interface PhoneRequest {
  /** The device ID of the phone that asks, as the encrypted link proved it. */
  phone: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer;
}

export interface PhoneAnswer {
  status: number;
  headers: Record<string, string>;
  /** An empty chunk only says that the answer is still going. */
  body: AsyncIterable<Uint8Array>;
  /**
   * These never end, so they may grow without limit, and a phone gets the newest of each kind.
   * `browser` makes its next chunk once the phone has the one before.
   */
  live?: 'events' | 'browser';
}

/** Answers a request. `signal` says when nobody wants the answer any more. */
export type Answerer = (request: PhoneRequest, signal: AbortSignal) => Promise<PhoneAnswer>;

type FromPhone = Extract<DeviceMessage, { type: 'request' | 'part' | 'cancel' }>;
type RequestMessage = Extract<DeviceMessage, { type: 'request' }>;
type Part = Pick<Extract<DeviceMessage, { type: 'part' }>, 'body' | 'more'>;

interface Open {
  readonly peer: string;
  readonly id: string;
  readonly request: Omit<PhoneRequest, 'body' | 'phone'>;
  readonly parts: Buffer[];
  size: number;
  /** The whole request has arrived, and is being answered. */
  isComplete: boolean;
  live: PhoneAnswer['live'];
  /** The parts sent last, until the phone has them. */
  onTheWay: Promise<unknown>[];
  /** Runs out when the rest of the request doesn't come. */
  timer?: ReturnType<typeof setTimeout>;
  readonly ended: AbortController;
}

interface PhoneState {
  /** By ID, until nothing works on them any more. So cancelling one doesn't make room at once. */
  readonly open: Map<string, Open>;
  readonly slots: Slots;
  /** Short messages on their way: refusals, and requests this engine gave up on. */
  notes: number;
}

/** What phones ask for over one connection to the relay, and the engine's answers (RLY-6). */
export class LinkRequests {
  readonly #phones = new Map<string, PhoneState>();

  constructor(
    private readonly options: {
      answer: Answerer;
      /** Resolves once the phone has the message. */
      send(peer: string, message: DeviceMessage): Promise<void>;
    },
  ) {}

  /** Takes a message. Whatever it starts goes on by itself. */
  receive(peer: string, message: FromPhone): void {
    const { open } = this.#phone(peer);
    const known = open.get(message.id);
    switch (message.type) {
      case 'cancel':
        if (known) this.#end(known);
        break;
      case 'part':
        if (!known) this.#note(peer, { type: 'cancel', id: message.id });
        else this.#add(known, message);
        break;
      case 'request':
        // The same one again must not run twice.
        if (!known) this.#start(peer, message);
    }
  }

  /** Ends everything, or everything of a phone that may not ask any more. */
  end(peer?: string): void {
    for (const [id, { open }] of this.#phones) {
      if (peer !== undefined && id !== peer) continue;
      for (const each of open.values()) this.#end(each);
      this.#phones.delete(id);
    }
  }

  /** Whether a phone gets live events, which it does while its app is open. */
  getsEvents(peer: string): boolean {
    return [...(this.#phones.get(peer)?.open.values() ?? [])].some(
      (each) => each.live === 'events',
    );
  }

  #phone(peer: string): PhoneState {
    const phone = this.#phones.get(peer) ?? {
      open: new Map(),
      slots: new Slots(PARTS_AT_ONCE),
      notes: 0,
    };
    this.#phones.set(peer, phone);
    return phone;
  }

  #start(peer: string, message: RequestMessage): void {
    const { id, method, path, headers } = message;
    const added: Open = {
      peer,
      id,
      request: { method, path, headers },
      parts: [],
      size: 0,
      isComplete: false,
      live: undefined,
      onTheWay: [],
      ended: new AbortController(),
    };
    const { open } = this.#phone(peer);
    if (open.size >= MAX_OPEN) {
      this.#refuse(added, 429);
      return;
    }
    open.set(id, added);
    this.#add(added, message);
  }

  #add(open: Open, { n = 0, body, more }: Part & { n?: number }): void {
    if (open.isComplete || open.ended.signal.aborted) return;
    clearTimeout(open.timer);
    // The relay can drop messages, and a request with a hole must not run.
    if (n !== open.parts.length) {
      this.#refuse(open, 400);
      return;
    }
    const part = body ? unpack(body, MAX_REQUEST_BYTES - open.size) : Buffer.alloc(0);
    if (!Buffer.isBuffer(part)) {
      this.#refuse(open, part === 'too-large' ? 413 : 400);
      return;
    }
    open.parts.push(part);
    open.size += part.length;
    if (more) {
      if (open.parts.length >= MAX_PARTS) this.#refuse(open, 413);
      else open.timer = setTimeout(() => this.#refuse(open, 408), NEXT_PART_MS).unref();
      return;
    }
    open.isComplete = true;
    void this.#answer(open);
  }

  async #answer(open: Open): Promise<void> {
    const { signal } = open.ended;
    let count = 0;
    try {
      const content = Buffer.concat(open.parts.splice(0));
      const request = { ...open.request, phone: open.peer, body: content };
      const { status, headers, body, live } = await this.options.answer(request, signal);
      const length = status === 204 ? 0 : lengthIn(headers);
      if (live) this.#onlyLive(open, live);
      else if (length !== undefined && length > MAX_ANSWER_BYTES) return this.#refuse(open, 413);
      const { id } = open;
      const send = (part: Part) => {
        const n = count++;
        return this.#write(
          open,
          n === 0
            ? { type: 'response', id, status, headers, ...part }
            : { type: 'part', id, n, ...part },
        );
      };
      // Without a length, the first chunk may be long in coming, and the phone waits for the status.
      if (length === undefined) await send({ more: true });
      let sent = 0;
      let isDone = false;
      for await (const chunk of body) {
        if (chunk.length === 0) await send({ more: true });
        for (let at = 0; at < chunk.length; at += PART_BYTES) {
          const part = chunk.subarray(at, at + PART_BYTES);
          sent += part.length;
          if (!live && sent > MAX_ANSWER_BYTES) throw new Error('The answer is too large');
          isDone = sent === length;
          await send({ body: deflateRawSync(part).toString('base64'), more: !isDone });
        }
        const { onTheWay } = open;
        open.onTheWay = [];
        if (live === 'browser') await Promise.all(onTheWay);
      }
      if (isDone) return;
      if (length !== undefined && sent !== length) throw new Error('The answer was cut short');
      await send({});
    } catch (error) {
      // The phone went, or doesn't want it any more.
      if (signal.aborted) return;
      log.error('phones.answer_failed', error);
      if (count === 0) this.#refuse(open, 500);
      else this.#giveUp(open);
    } finally {
      this.#phones.get(open.peer)?.open.delete(open.id);
    }
  }

  /** Sends a message when it is its turn. Doesn't wait until the phone has it. */
  async #write(open: Open, message: DeviceMessage): Promise<void> {
    const { signal } = open.ended;
    const { slots } = this.#phone(open.peer);
    await slots.take(signal);
    if (signal.aborted) {
      slots.give();
      throw signal.reason;
    }
    const received = this.options
      .send(open.peer, message)
      .catch((error: unknown) => {
        // Without a receipt there may be a hole in the answer, so there is no use in the rest.
        log.info('phones.answer_lost', { reason: codeOf(error) });
        this.#giveUp(open);
      })
      .finally(() => slots.give());
    open.onTheWay.push(received);
  }

  /** One of a kind is all a phone needs. An older one is from before it lost its connection. */
  #onlyLive(open: Open, live: NonNullable<PhoneAnswer['live']>): void {
    for (const other of this.#phone(open.peer).open.values()) {
      if (other.live === live) this.#giveUp(other);
    }
    open.live = live;
  }

  /** The phone doesn't want it any more, or isn't there to be told. */
  #end(open: Open): void {
    clearTimeout(open.timer);
    open.ended.abort();
    open.parts.length = 0;
    if (!open.isComplete) this.#phones.get(open.peer)?.open.delete(open.id);
  }

  /** Ends it, and tells the phone that no more will come. */
  #giveUp(open: Open): void {
    if (open.ended.signal.aborted) return;
    this.#end(open);
    this.#note(open.peer, { type: 'cancel', id: open.id });
  }

  /** Answers with only a status, whatever else the phone still sends. */
  #refuse(open: Open, status: number): void {
    if (open.ended.signal.aborted) return;
    this.#end(open);
    this.#note(open.peer, { type: 'response', id: open.id, status, headers: {} });
  }

  /** Says something short without waiting for a turn. A phone that provokes many gets only a few. */
  #note(peer: string, message: DeviceMessage): void {
    const phone = this.#phone(peer);
    if (phone.notes >= MAX_NOTES) return;
    phone.notes += 1;
    this.options
      .send(peer, message)
      .catch((error: unknown) => log.info('phones.note_lost', { reason: codeOf(error) }))
      .finally(() => {
        phone.notes -= 1;
      });
  }
}

function lengthIn(headers: Record<string, string>): number | undefined {
  const length = headers['content-length'];
  return length === undefined ? undefined : Number(length);
}

function unpack(body: string, maxOutputLength: number): Buffer | 'broken' | 'too-large' {
  // Zlib takes no limit of 0.
  if (maxOutputLength === 0) return 'too-large';
  try {
    // Copied, because what zlib returns keeps a much larger buffer alive.
    return Buffer.from(inflateRawSync(Buffer.from(body, 'base64'), { maxOutputLength }));
  } catch (error) {
    return error instanceof RangeError ? 'too-large' : 'broken';
  }
}
