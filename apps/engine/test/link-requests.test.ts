import { randomBytes } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceMessage } from '../src/phones/device-messages.js';
import { encodeMessage } from '../src/phones/device-messages.js';
import {
  type Answerer,
  LinkRequests,
  type PhoneAnswer,
  type PhoneRequest,
} from '../src/phones/link-requests.js';
import { Slots } from '../src/phones/slots.js';

const PHONE = 'a'.repeat(43);
const OTHER = 'b'.repeat(43);
const MB = 1024 * 1024;
const newId = () => randomBytes(16).toString('base64url');
const pack = (body: string | Buffer) => deflateRawSync(body).toString('base64');

async function* chunks(...all: (string | Buffer)[]) {
  for (const each of all) yield Buffer.from(each);
}

describe('slots', () => {
  it('go to whoever has waited longest', async () => {
    const slots = new Slots(1);
    const { signal } = new AbortController();
    await slots.take(signal);
    const order: string[] = [];
    const waiting = ['first', 'second', 'third'].map(async (name) => {
      await slots.take(signal);
      order.push(name);
      slots.give();
    });
    slots.give();
    await Promise.all(waiting);
    expect(order).toEqual(['first', 'second', 'third']);
  });

  it('go past someone who left the queue', async () => {
    const slots = new Slots(1);
    const { signal } = new AbortController();
    await slots.take(signal);
    const leaving = new AbortController();
    const left = slots.take(leaving.signal);
    const next = slots.take(signal);
    leaving.abort(new Error('gone'));
    await expect(left).rejects.toThrow('gone');
    slots.give();
    await next;
    await expect(slots.take(AbortSignal.abort(new Error('late')))).rejects.toThrow('late');
  });
});

describe('requests over the link', () => {
  let sent: { peer: string; message: DeviceMessage }[];
  let asked: PhoneRequest[];
  let answer: Answerer;
  /** Settles when the phone has a message. */
  let receipt: () => Promise<void>;
  let requests: LinkRequests;

  beforeEach(() => {
    sent = [];
    asked = [];
    receipt = async () => undefined;
    answer = async () => ({ status: 200, headers: {}, body: chunks('ok') });
    requests = new LinkRequests({
      answer: (request, signal) => {
        asked.push(request);
        return answer(request, signal);
      },
      send: (peer, message) => {
        sent.push({ peer, message });
        return receipt();
      },
    });
  });

  const ask = (change: Partial<Extract<DeviceMessage, { type: 'request' }>> = {}, peer = PHONE) => {
    const id = change.id ?? newId();
    requests.receive(peer, {
      type: 'request',
      method: 'GET',
      path: '/v1/x',
      headers: {},
      ...change,
      id,
    });
    return id;
  };
  const about = (id: string) =>
    sent.map(({ message }) => message).filter((message) => 'id' in message && message.id === id);
  /** The answer once it is complete, put together as a phone does. */
  const answered = (id: string) =>
    vi.waitFor(() => {
      const [first, ...rest] = about(id);
      const last = rest.at(-1) ?? first;
      if (first?.type !== 'response' || !last || ('more' in last && last.more)) {
        throw new Error('Not complete yet');
      }
      const parts = [first, ...rest].map((each) => ('body' in each && each.body) || pack(''));
      const body = Buffer.concat(parts.map((each) => inflateRawSync(Buffer.from(each, 'base64'))));
      return { status: first.status, headers: first.headers, body, last: last.type };
    });

  it('answers with the status, headers and content', async () => {
    answer = async () => ({ status: 201, headers: { etag: 'x' }, body: chunks('hel', 'lo') });
    const id = ask({ method: 'POST', path: '/v1/a?b=c', headers: { range: 'bytes=0-1' } });
    expect(await answered(id)).toMatchObject({ status: 201, headers: { etag: 'x' } });
    expect(String((await answered(id)).body)).toBe('hello');
    expect(asked).toEqual([
      {
        phone: PHONE,
        method: 'POST',
        path: '/v1/a?b=c',
        headers: { range: 'bytes=0-1' },
        body: Buffer.alloc(0),
      },
    ]);
  });

  it('needs one message for a small answer whose length is known', async () => {
    answer = async () => ({ status: 200, headers: { 'content-length': '2' }, body: chunks('ok') });
    const small = ask();
    expect(String((await answered(small)).body)).toBe('ok');
    answer = async () => ({ status: 204, headers: {}, body: chunks() });
    const none = ask();
    await answered(none);
    expect([about(small).length, about(none).length]).toEqual([1, 1]);
  });

  it('puts a request together from its parts', async () => {
    const id = ask({ method: 'POST', body: pack('one '), more: true });
    requests.receive(PHONE, { type: 'part', id, n: 1, body: pack('two'), more: true });
    expect(asked).toEqual([]);
    requests.receive(PHONE, { type: 'part', id, n: 2 });
    await answered(id);
    expect(String(asked[0]?.body)).toBe('one two');
  });

  it('splits a large answer into messages that fit, even if it doesn’t shrink', async () => {
    const large = randomBytes(MB);
    const headers = { 'content-length': String(MB), 'content-security-policy': 'x'.repeat(2000) };
    answer = async () => ({ status: 200, headers, body: chunks(large) });
    const id = ask();
    expect((await answered(id)).body.equals(large)).toBe(true);
    // 64 KB, less what the encryption adds.
    for (const message of about(id)) expect(encodeMessage(message).length).toBeLessThan(65_400);
  });

  it('lets a small answer past a large one, and has few parts on their way at once', async () => {
    const receipts: (() => void)[] = [];
    receipt = () => new Promise((resolve) => receipts.push(resolve));
    answer = async ({ path }) => ({
      status: 200,
      headers: {},
      body: path === '/v1/large' ? chunks(randomBytes(2 * MB)) : chunks('ok'),
    });
    const large = [ask({ path: '/v1/large' }), ask({ path: '/v1/large' })];
    await vi.waitFor(() => expect(sent).toHaveLength(8));
    const small = ask();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toHaveLength(8);
    const receiving = setInterval(() => receipts.shift()?.(), 1);
    for (const each of large) await answered(each);
    clearInterval(receiving);
    const order = sent.map(({ message }) => 'id' in message && message.id);
    // Three messages, each after one of both others.
    expect(order.lastIndexOf(small)).toBeLessThan(20);
    expect(order.length).toBeGreaterThan(50);
  });

  it('runs a request once, however often it comes', async () => {
    const waiting = Promise.withResolvers<PhoneAnswer>();
    answer = () => waiting.promise;
    const id = ask();
    ask({ id });
    requests.receive(PHONE, { type: 'part', id, n: 1 });
    waiting.resolve({ status: 200, headers: {}, body: chunks('ok') });
    expect(await answered(id)).toMatchObject({ status: 200 });
    expect(asked).toHaveLength(1);
  });

  it.each([
    ['more than 1 MB', randomBytes(MB + 1), 413],
    ['a little that unpacks to more than 1 MB', Buffer.alloc(50 * MB), 413],
  ])('refuses a request with %s', async (_what, body, status) => {
    const id = ask({ method: 'POST', body: pack(body) });
    expect(await answered(id)).toMatchObject({ status });
    expect(asked).toEqual([]);
  });

  it('refuses a request that adds up to more than 1 MB', async () => {
    const id = ask({ method: 'POST', body: pack(randomBytes(MB)), more: true });
    expect(about(id)).toEqual([]);
    requests.receive(PHONE, { type: 'part', id, n: 1, body: pack('x') });
    expect(await answered(id)).toMatchObject({ status: 413 });
    expect(asked).toEqual([]);
  });

  it('refuses content it can’t unpack', async () => {
    const id = ask({ method: 'POST', body: Buffer.from('not deflate').toString('base64') });
    expect(await answered(id)).toMatchObject({ status: 400 });
  });

  it('refuses more than 32 requests at once, for each phone', async () => {
    answer = () => new Promise(() => undefined);
    for (let count = 0; count < 32; count++) ask();
    expect(await answered(ask())).toMatchObject({ status: 429 });
    const elsewhere = ask({}, OTHER);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(about(elsewhere)).toEqual([]);
    expect(asked).toHaveLength(33);
  });

  it('refuses an answer of more than 10 MB, or ends it when that shows too late', async () => {
    const headers = { 'content-length': String(10 * MB + 1) };
    answer = async () => ({ status: 200, headers, body: chunks('x') });
    expect(await answered(ask())).toMatchObject({ status: 413 });

    const body = () => chunks(...Array<Buffer>(11).fill(Buffer.alloc(MB)));
    answer = async () => ({ status: 200, headers: {}, body: body() });
    expect(await answered(ask())).toMatchObject({ last: 'cancel' });
    answer = async () => ({ status: 200, headers: {}, body: body(), live: 'events' });
    expect((await answered(ask())).body).toHaveLength(11 * MB);
  });

  it('never passes off a broken answer as a whole one', async () => {
    answer = async () => ({ status: 200, headers: { 'content-length': '9' }, body: chunks('cut') });
    expect(await answered(ask())).toMatchObject({ last: 'cancel' });
    answer = async () => {
      throw new Error('database is locked');
    };
    expect(await answered(ask())).toMatchObject({ status: 500, last: 'response' });
  });

  it('ends an answer whose part got no receipt', async () => {
    let count = 0;
    receipt = async () => {
      if (++count === 3) throw new Error('timeout');
    };
    let signal: AbortSignal | undefined;
    answer = async (_request, wanted) => {
      signal = wanted;
      return { status: 200, headers: {}, body: chunks(randomBytes(5 * MB)) };
    };
    const id = ask();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(about(id).length).toBeLessThan(20);
    // Or it would wait for the rest.
    expect(about(id).filter(({ type }) => type === 'cancel')).toHaveLength(1);
    expect(about(id).at(-1)).toEqual({ type: 'cancel', id });
  });

  it.each([
    ['cancels it', (id: string) => requests.receive(PHONE, { type: 'cancel', id }), 1],
    ['is unpaired', () => requests.end(PHONE), 1],
    ['loses the connection', () => requests.end(), 2],
  ])('stops working on an answer when the phone %s', async (_when, end, stopped) => {
    const signals: AbortSignal[] = [];
    answer = (_request, signal) => {
      signals.push(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      });
    };
    const id = ask();
    ask({}, OTHER);
    end(id);
    expect(signals.filter((signal) => signal.aborted)).toHaveLength(stopped);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent).toEqual([]);
  });

  it('tells a phone that adds to a request it doesn’t know', async () => {
    const id = newId();
    requests.receive(PHONE, { type: 'part', id, n: 1, body: pack('x') });
    expect(about(id)).toEqual([{ type: 'cancel', id }]);
  });

  it('passes on that a live answer is still going', async () => {
    answer = async () => ({ status: 200, headers: {}, body: chunks('', 'event'), live: 'events' });
    const id = ask();
    await answered(id);
    expect(about(id).slice(0, 2)).toEqual([
      { type: 'response', id, status: 200, headers: {}, more: true },
      { type: 'part', id, n: 1, more: true },
    ]);
  });

  it('numbers the parts of an answer, so that a phone notices a lost one', async () => {
    answer = async () => ({ status: 200, headers: {}, body: chunks('a', 'b', 'c') });
    const id = ask();
    await answered(id);
    const [, ...parts] = about(id);
    expect(parts.map((part) => 'n' in part && part.n)).toEqual([1, 2, 3, 4]);
  });

  it('never runs a request with a hole in it', async () => {
    const id = ask({ method: 'POST', body: pack('delete '), more: true });
    requests.receive(PHONE, { type: 'part', id, n: 2, body: pack('everything') });
    expect(await answered(id)).toMatchObject({ status: 400 });
    expect(asked).toEqual([]);
  });

  it('refuses a request in more than 100 parts', async () => {
    const id = ask({ method: 'POST', body: pack('x'), more: true });
    for (let n = 1; n < 100; n++) {
      expect(about(id)).toEqual([]);
      requests.receive(PHONE, { type: 'part', id, n, body: pack('x'), more: true });
    }
    expect(await answered(id)).toMatchObject({ status: 413 });
  });

  it('gives up on a request when its next part takes 45 seconds', async () => {
    vi.useFakeTimers();
    try {
      const id = ask({ method: 'POST', body: pack('x'), more: true });
      vi.advanceTimersByTime(44_000);
      requests.receive(PHONE, { type: 'part', id, n: 1, more: true });
      vi.advanceTimersByTime(44_000);
      expect(about(id)).toEqual([]);
      vi.advanceTimersByTime(1000);
      expect(about(id)).toEqual([{ type: 'response', id, status: 408, headers: {} }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a cancelled request until nothing works on it any more', async () => {
    const working: (() => void)[] = [];
    answer = () =>
      new Promise((resolve) =>
        working.push(() => resolve({ status: 200, headers: {}, body: chunks('ok') })),
      );
    for (let count = 0; count < 32; count++) {
      requests.receive(PHONE, { type: 'cancel', id: ask() });
    }
    expect(await answered(ask())).toMatchObject({ status: 429 });
    for (const finish of working.splice(0)) finish();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const id = ask();
    working.shift()?.();
    expect(await answered(id)).toMatchObject({ status: 200 });
  });

  it('stops waiting for a turn when the phone cancels', async () => {
    const lost = Promise.withResolvers<void>();
    receipt = () => lost.promise;
    let reading = 0;
    answer = async () => ({
      status: 200,
      headers: {},
      body: (async function* () {
        reading += 1;
        try {
          yield randomBytes(MB);
        } finally {
          reading -= 1;
        }
      })(),
    });
    const ids = Array.from({ length: 32 }, () => ask());
    await vi.waitFor(() => expect(sent).toHaveLength(8));
    for (const id of ids) requests.receive(PHONE, { type: 'cancel', id });
    await vi.waitFor(() => expect(reading).toBe(0));
    // It knows, so it isn't told either, even though the parts on their way are lost.
    lost.reject(new Error('timeout'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent).toHaveLength(8);
  });

  it('has few refusals on their way at once', async () => {
    receipt = () => new Promise(() => undefined);
    for (let count = 0; count < 1000; count++) {
      requests.receive(PHONE, { type: 'part', id: newId(), n: 1 });
    }
    expect(sent).toHaveLength(32);
  });

  it('keeps only the newest live answer of each kind for a phone', async () => {
    let live: PhoneAnswer['live'] = 'browser';
    answer = async (_request, signal) => ({
      status: 200,
      headers: {},
      live,
      body: (async function* () {
        yield Buffer.from('event');
        await new Promise((resolve) => signal.addEventListener('abort', resolve));
      })(),
    });
    const browser = ask();
    await vi.waitFor(() => expect(about(browser)).toHaveLength(2));
    live = 'events';
    const first = ask();
    const elsewhere = ask({}, OTHER);
    await vi.waitFor(() => expect(about(first)).toHaveLength(2));
    const second = ask();
    await vi.waitFor(() => expect(about(second)).toHaveLength(2));
    expect(about(first).at(-1)).toEqual({ type: 'cancel', id: first });
    for (const id of [second, elsewhere, browser]) {
      expect(about(id).at(-1)).toMatchObject({ type: 'part' });
    }
  });
});
