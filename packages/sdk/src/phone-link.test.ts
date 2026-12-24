import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TippiClient } from './client.js';
import { subscribeEvents } from './events.js';
import { askPhone, onPhoneShare, openOnPhone, pickOnPhone, sharedOnPhone } from './phone-app.js';
import { fetchThrough, type PhoneLink } from './phone-link.js';

const encode = (text: string) => btoa(text);
const decode = (bytes?: Uint8Array) => new TextDecoder().decode(bytes);

describe('fetch through a phone app', () => {
  let asked: { type: string; id: string; [key: string]: unknown }[];
  let link: PhoneLink;
  let fetchIt: typeof fetch;
  const tell = (message: object) => link.onmessage?.({ data: JSON.stringify(message) });
  const latest = async () => {
    await vi.waitFor(() => expect(asked).not.toHaveLength(0));
    const message = asked.at(-1);
    if (!message) throw new Error('Nothing was asked');
    return message;
  };

  beforeEach(() => {
    asked = [];
    link = { postMessage: (text) => asked.push(JSON.parse(text)), onmessage: null };
    fetchIt = fetchThrough(link);
  });

  it('carries a request and its answer for the engine’s client', async () => {
    const client = new TippiClient({ baseUrl: 'tippi-app://app', fetch: fetchIt });
    const reading = client.preferences.update({ theme: 'dark' });
    const { id, ...request } = await latest();
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(request).toEqual({
      type: 'request',
      method: 'PATCH',
      path: '/v1/preferences',
      headers: { 'content-type': 'application/json' },
      body: encode('{"theme":"dark"}'),
    });
    tell({ type: 'response', id, status: 409, headers: {}, body: encode('{"error":'), more: true });
    tell({ type: 'part', id, body: encode('"Not now"}') });
    await expect(reading).rejects.toMatchObject({ status: 409, message: 'Not now' });
  });

  it('says why something was refused although the link has no words for it', async () => {
    const client = new TippiClient({ baseUrl: 'tippi-app://app', fetch: fetchIt });
    const reading = client.preferences.get();
    const { id } = await latest();
    tell({ type: 'response', id, status: 413, headers: {} });
    await expect(reading).rejects.toMatchObject({ status: 413, message: 'It is too large' });
  });

  it('works where the web view has no `Promise.withResolvers`, as in iOS 17.0', async () => {
    const { withResolvers } = Promise;
    Reflect.deleteProperty(Promise, 'withResolvers');
    try {
      const asking = fetchIt('tippi-app://app/v1/x');
      const { id } = await latest();
      tell({ type: 'response', id, status: 204, headers: {} });
      expect((await asking).status).toBe(204);
    } finally {
      Promise.withResolvers = withResolvers;
    }
  });

  it('sends bytes as they are, however many', async () => {
    const bytes = new Uint8Array(100_000).map((_, at) => at % 256);
    void fetchIt('tippi-app://app/v1/x?name=a%20b', { method: 'POST', body: new Blob([bytes]) });
    const { path, body } = await latest();
    expect(path).toBe('/v1/x?name=a%20b');
    expect(Uint8Array.from(atob(String(body)), (letter) => letter.charCodeAt(0))).toEqual(bytes);
  });

  it('answers as soon as the status is known, and passes content on as it comes', async () => {
    const asking = fetchIt('tippi-app://app/v1/x');
    const { id } = await latest();
    tell({ type: 'response', id, status: 200, headers: { etag: 'x' }, more: true });
    const response = await asking;
    expect(response.headers.get('etag')).toBe('x');
    const reader = response.body?.getReader();
    tell({ type: 'part', id, body: encode('one'), more: true });
    expect(decode((await reader?.read())?.value)).toBe('one');
    tell({ type: 'part', id });
    expect((await reader?.read())?.done).toBe(true);
  });

  it('takes an answer without content', async () => {
    const asking = fetchIt('tippi-app://app/v1/x', { method: 'DELETE' });
    tell({ type: 'response', id: (await latest()).id, status: 204, headers: {} });
    const response = await asking;
    expect([response.status, await response.text()]).toEqual([204, '']);
  });

  it('fails when the connection is lost, before or during the answer', async () => {
    const before = fetchIt('tippi-app://app/v1/x');
    tell({ type: 'cancel', id: (await latest()).id });
    await expect(before).rejects.toThrow('connection was lost');

    asked = [];
    const during = fetchIt('tippi-app://app/v1/x');
    const { id } = await latest();
    tell({ type: 'response', id, status: 200, headers: {}, body: encode('half'), more: true });
    const response = await during;
    tell({ type: 'cancel', id });
    await expect(response.text()).rejects.toThrow('connection was lost');
  });

  it('tells the app when the page no longer wants the answer', async () => {
    const wanted = new AbortController();
    const asking = fetchIt('tippi-app://app/v1/x', { signal: wanted.signal });
    const { id } = await latest();
    wanted.abort();
    await expect(asking).rejects.toMatchObject({ name: 'AbortError' });
    expect(asked.at(-1)).toEqual({ type: 'cancel', id });
    tell({ type: 'response', id, status: 200, headers: {} });
    expect(asked).toHaveLength(2);
  });

  it('asks for nothing when the page changes its mind at once', async () => {
    const wanted = new AbortController();
    const asking = fetchIt('tippi-app://app/v1/x', { signal: wanted.signal });
    wanted.abort();
    await expect(asking).rejects.toMatchObject({ name: 'AbortError' });
    expect(asked).toEqual([]);
  });

  it('asks the app about notifications, and does without an app that can’t say', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const early = askPhone(link, 'permission');
    const late = askPhone(link, 'permission');
    const request = askPhone(link, 'request');
    const id = expect.any(String);
    expect(asked).toEqual([
      { type: 'notifications', id, ask: 'permission' },
      { type: 'notifications', id, ask: 'permission' },
      { type: 'notifications', id, ask: 'request' },
    ]);
    const answer = (at: number, permission: string) =>
      tell({ type: 'notifications', id: asked[at]?.id, permission });
    // Each is told what it asked for, whatever comes first.
    answer(1, 'granted');
    answer(0, 'denied');
    expect([await early, await late]).toEqual(['denied', 'granted']);
    const unanswered = askPhone(link, 'permission');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await unanswered).toBeUndefined();
    // However long the user thinks about it.
    answer(2, 'granted');
    expect(await request).toBe('granted');
    vi.useRealTimers();
  });

  it('has the app pick, share and open files', async () => {
    const id = expect.any(String);
    const file = { name: 'a.jpg', type: 'image/jpeg', size: 3, path: '/picked/x' };
    const large = { name: 'b.mov', type: 'video/quicktime', size: 60_000_000 };
    const picking = pickOnPhone(link, 'photos', false);
    expect(asked).toEqual([{ type: 'pick', id, from: 'photos', original: false }]);
    tell({ type: 'picked', id: asked[0]?.id, files: [file, large] });
    expect(await picking).toEqual([file, large]);

    // An address of the page's own that isn't for this would be read as if the user had picked it.
    const odd = pickOnPhone(link, 'files', true);
    tell({ type: 'picked', id: asked[1]?.id, files: [{ ...file, path: '/v1/preferences' }] });
    expect(await odd).toEqual([]);

    const heard = vi.fn();
    const stop = onPhoneShare(heard);
    tell({ type: 'shared' });
    expect(heard).toHaveBeenCalledOnce();
    const sharing = sharedOnPhone(link);
    tell({ type: 'shared', id: asked[2]?.id, shares: ['s'], files: [file], text: 'look' });
    expect(await sharing).toMatchObject({ shares: ['s'], files: [file], text: 'look' });
    expect(heard).toHaveBeenCalledOnce();
    stop();
    tell({ type: 'shared' });
    expect(heard).toHaveBeenCalledOnce();

    const opening = openOnPhone(link, 'save', { path: '/v1/projects/p/content?path=a', name: 'a' });
    expect(asked[3]).toEqual({
      type: 'file',
      id,
      ask: 'save',
      path: '/v1/projects/p/content?path=a',
      name: 'a',
    });
    tell({ type: 'file', id: asked[3]?.id, status: 'done' });
    expect(await opening).toBe('done');
  });

  it('ignores what it doesn’t know', async () => {
    const asking = fetchIt('tippi-app://app/v1/x');
    const { id } = await latest();
    link.onmessage?.({ data: 'not json' });
    tell({ type: 'later', id });
    tell({ type: 'response', id: 'another', status: 500, headers: {} });
    tell({ type: 'response', id, status: 200, headers: {}, body: encode('ok') });
    expect(await (await asking).text()).toBe('ok');
  });

  it('reads live events line by line, and connects again when they end', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const heard: string[] = [];
    const stop = subscribeEvents({
      baseUrl: 'tippi-app://app',
      fetch: fetchIt,
      onEvent: (event) => heard.push(event.type),
      onStatus: (connected) => heard.push(connected ? 'on' : 'off'),
    });
    await vi.advanceTimersByTimeAsync(0);
    const first = asked.at(-1);
    expect(first).toMatchObject({ method: 'GET', path: '/v1/events' });
    tell({ type: 'response', id: first?.id, status: 200, headers: {}, more: true });
    const line = `${JSON.stringify({ type: 'session.deleted', sessionId: '01J00000000000000000000000' })}\n`;
    tell({ type: 'part', id: first?.id, body: encode(line.slice(0, 9)), more: true });
    tell({ type: 'part', id: first?.id, more: true });
    tell({ type: 'part', id: first?.id, body: encode(line.slice(9) + line), more: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(heard).toEqual(['on', 'session.deleted', 'session.deleted']);

    tell({ type: 'cancel', id: first?.id });
    await vi.advanceTimersByTimeAsync(500);
    expect(heard.at(-1)).toBe('off');
    expect(asked.at(-1)).toMatchObject({ type: 'request', path: '/v1/events' });
    expect(asked.at(-1)?.id).not.toBe(first?.id);
    stop();
    expect(asked.at(-1)?.type).toBe('cancel');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(asked).toHaveLength(3);
    vi.useRealTimers();
  });

  it('connects again at once when the page is back on screen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    vi.stubGlobal('document', page);
    const stop = subscribeEvents({
      baseUrl: 'tippi-app://app',
      fetch: fetchIt,
      onEvent: () => undefined,
    });
    const show = async () => {
      page.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    };
    await vi.advanceTimersByTimeAsync(0);
    tell({ type: 'cancel', id: asked.at(-1)?.id });
    await show();
    expect(asked).toHaveLength(1);
    page.visibilityState = 'visible';
    await show();
    expect(asked).toHaveLength(2);
    // Not a second one beside it, now or when the pause would have ended.
    await show();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(asked).toHaveLength(2);
    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
});
