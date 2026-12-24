import type { LiveInput } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type LiveViewConnection, openLiveView } from './live-view.js';

const wheel = (deltaY: number): LiveInput => ({
  type: 'mouse',
  event: 'wheel',
  x: 1,
  y: 1,
  button: 'none',
  buttons: 0,
  clickCount: 0,
  deltaX: 0,
  deltaY,
  modifiers: 0,
});
const text = (value: string): LiveInput => ({ type: 'text', text: value });

describe('the live view over requests', () => {
  let seen: string[];
  let lost: number;
  /** The streams that were asked for, by address. */
  let streams: {
    path: string;
    say(message: object): void;
    end(): void;
    signal?: AbortSignal | null;
  }[];
  let posts: {
    path: string;
    body: { tabId: string; inputs: LiveInput[] };
    answer(status: number): void;
  }[];
  let live: LiveViewConnection;
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    seen = [];
    lost = 0;
    streams = [];
    posts = [];
    const fetchIt: typeof fetch = async (input, init) => {
      const { pathname, search } = new URL(String(input));
      const path = pathname + search;
      if (init?.method === 'POST') {
        return new Promise((resolve) => {
          const answer = (status: number) => resolve(new Response(null, { status }));
          posts.push({ path, body: JSON.parse(String(init.body)), answer });
        });
      }
      const { readable, writable } = new TransformStream<Uint8Array>();
      const writer = writable.getWriter();
      const say = (message: object) =>
        void writer.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
      streams.push({ path, say, end: () => void writer.close(), signal: init?.signal });
      return new Response(readable);
    };
    live = openLiveView({
      sessionId: 'chat',
      baseUrl: 'tippi-app://app',
      fetch: fetchIt,
      onMessage: (message) => seen.push(message.type === 'frame' ? message.data : message.type),
      onInputLost: () => {
        lost += 1;
      },
    });
    await settle();
  });

  afterEach(() => {
    live.close();
    vi.useRealTimers();
  });

  it('reads the messages line by line, and connects again when they end', async () => {
    expect(streams[0]?.path).toBe('/v1/browser/live?session=chat');
    streams[0]?.say({ type: 'tabs', state: 'running', tabs: [], shown: null });
    streams[0]?.say({ type: 'frame', tabId: 'a', data: 'jpeg', width: 1, height: 1 });
    await settle();
    expect(seen).toEqual(['tabs', 'jpeg']);
    streams[0]?.end();
    await vi.advanceTimersByTimeAsync(500);
    expect(streams).toHaveLength(2);
    live.close();
    expect(streams[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(streams).toHaveLength(2);
  });

  it('asks for another tab, and for that one again after a break', async () => {
    live.send({ type: 'select', tabId: 'b' });
    await settle();
    expect(streams[0]?.signal?.aborted).toBe(true);
    streams[1]?.end();
    await vi.advanceTimersByTimeAsync(500);
    const path = '/v1/browser/live?session=chat&tab=b';
    expect(streams.slice(1).map((each) => each.path)).toEqual([path, path]);
  });

  it('sends what the user does in order, one request at a time', async () => {
    for (const input of [text('0'), text('1')]) live.send({ type: 'input', tabId: 'a', input });
    await settle();
    const inputs = [wheel(3), wheel(4), text('2'), wheel(5)];
    for (const input of inputs) live.send({ type: 'input', tabId: 'a', input });
    live.send({ type: 'input', tabId: 'b', input: wheel(6) });
    await settle();
    expect(posts.map(({ path, body }) => [path, body])).toEqual([
      ['/v1/sessions/chat/browser/input', { tabId: 'a', inputs: [text('0'), text('1')] }],
    ]);
    posts[0]?.answer(204);
    await settle();
    expect(posts[1]?.body).toEqual({ tabId: 'a', inputs: [wheel(7), text('2'), wheel(5)] });
    posts[1]?.answer(204);
    await settle();
    expect(posts[2]?.body).toEqual({ tabId: 'b', inputs: [wheel(6)] });
    expect(lost).toBe(0);
  });

  it('sends no more than the engine takes at once', async () => {
    for (let count = 0; count < 202; count++) {
      live.send({ type: 'input', tabId: 'a', input: text(String(count)) });
    }
    for (let count = 0; count < 4; count++) {
      await settle();
      posts[count]?.answer(204);
    }
    expect(posts.map(({ body }) => body.inputs.length)).toEqual([100, 100, 2]);
  });

  it('says what was lost, and sends neither that nor what waited behind it', async () => {
    live.send({ type: 'input', tabId: 'a', input: text('1') });
    await settle();
    live.send({ type: 'input', tabId: 'a', input: text('2') });
    posts[0]?.answer(409);
    await settle();
    expect([posts.length, lost]).toEqual([1, 1]);
    live.send({ type: 'input', tabId: 'a', input: text('3') });
    await settle();
    expect(posts[1]?.body.inputs).toEqual([text('3')]);
  });
});
