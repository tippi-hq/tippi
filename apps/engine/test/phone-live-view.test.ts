import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { type LiveInput, LiveServerMessage } from '@tippi/protocol';
import type { Page } from 'patchright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Tab } from '../src/browser/browsers.js';
import { loadConfig } from '../src/config.js';
import { Engine } from '../src/engine.js';
import { memoryKeychain } from '../src/secrets/keychain.js';
import { createServer } from '../src/server/server.js';
import { fakeEmbedder } from './fake-embedder.js';
import { type FakeLink, fakeRelay } from './fake-relay.js';

const PHONE = 'a'.repeat(43);
const Message = z.object({
  type: z.string(),
  id: z.string().optional(),
  status: z.number().optional(),
  body: z.string().optional(),
  more: z.boolean().optional(),
});
const tap: LiveInput = {
  type: 'mouse',
  event: 'down',
  x: 1,
  y: 2,
  button: 'left',
  buttons: 1,
  clickCount: 1,
  deltaX: 0,
  deltaY: 0,
  modifiers: 0,
};

describe('the agents’ browser on a paired phone', () => {
  let engine: Engine;
  let app: NestFastifyApplication;
  let link: FakeLink;
  let chat: { id: string; projectId: string };
  let tabs: Tab[];
  let typed: LiveInput[];
  let isCasting: boolean;
  /** Has Chrome make a frame. Resolves when it may make the next one. */
  let paint: (data: string) => Promise<void>;
  /** What the phone hasn't said it has. Undefined while it says so at once. */
  let receipts: (() => void)[] | undefined;

  beforeAll(async () => {
    const home = mkdtempSync(join(tmpdir(), 'tippi-phone-browser-'));
    const relay = fakeRelay();
    engine = await Engine.open(loadConfig({ TIPPI_HOME: home, HOME: home }), {
      keychain: memoryKeychain(),
      embedder: fakeEmbedder().embedder,
      relay: relay.client,
    });
    await engine.start();
    app = await createServer(engine, 45_681);
    await app.init();
    const { scan } = await engine.phones.showCodes({ typed: false });
    const open = relay.links.at(-1);
    if (!open) throw new Error('The engine has not connected');
    link = open;
    link.use(PHONE, scan);
    await link.finish(PHONE);
    const send = link.send.bind(link);
    link.send = async (peer, message) => {
      await send(peer, message);
      if (receipts) await new Promise<void>((resolve) => receipts?.push(resolve));
    };
    const id = ask('POST', '/v1/agents', { roleId: 'content-writer' });
    await answered(id);
    chat = JSON.parse(textOf(id)).session;
  });

  afterAll(async () => {
    await app.close();
    await engine.stop();
  });

  beforeEach(() => {
    const { browsers } = engine.browser;
    receipts = undefined;
    isCasting = false;
    typed = [];
    tabs = ['t1', 't2'].map((id) => ({
      id,
      sessionId: chat.id,
      page: { id } as unknown as Page,
      title: id,
      handover: id === 't2' ? { approvalId: 'approval', from: 'https://a.example/' } : null,
      downloads: [],
      cdp: undefined,
    }));
    vi.spyOn(browsers, 'find').mockImplementation((id) => tabs.find((tab) => tab.id === id));
    vi.spyOn(browsers, 'state').mockImplementation((projectId) => ({
      projectId,
      state: 'running',
      tabs: tabs.map(({ id, sessionId, title }) => {
        return { id, sessionId, title, url: 'https://a.example/', handoverId: null };
      }),
    }));
    vi.spyOn(browsers, 'screencast').mockImplementation(async (_tab, onFrame) => {
      isCasting = true;
      paint = (data) => onFrame({ data, width: 1280, height: 713 });
      return async () => {
        isCasting = false;
      };
    });
    const { input } = browsers;
    vi.spyOn(browsers, 'input').mockImplementation(async (tab, each) => {
      // The real one, up to where it would reach Chrome.
      if (!tab.handover) return input.call(browsers, tab, each);
      typed.push(each);
    });
  });

  afterEach(() => vi.restoreAllMocks());

  const about = (id: string) =>
    link.sent.map(({ message }) => Message.parse(message)).filter((message) => message.id === id);
  const textOf = (id: string) =>
    about(id)
      .map(({ body }) => (body ? String(inflateRawSync(Buffer.from(body, 'base64'))) : ''))
      .join('');
  /** Waits for all of an answer. */
  async function answered(id: string) {
    await vi.waitFor(() => expect(about(id).at(-1)).toSatisfy((last) => last && !last.more));
    return about(id)[0]?.status;
  }
  const seen = (id: string) =>
    textOf(id)
      .split('\n')
      .slice(0, -1)
      .map((line) => LiveServerMessage.parse(JSON.parse(line)))
      .map((message) => (message.type === 'tabs' ? `tabs, ${message.shown}` : message.data));

  function ask(method: string, path: string, body?: unknown): string {
    const id = randomBytes(16).toString('base64url');
    const headers: Record<string, string> = body ? { 'content-type': 'application/json' } : {};
    const packed = body ? deflateRawSync(JSON.stringify(body)).toString('base64') : undefined;
    void link.hear(PHONE, { type: 'request', id, method, path, headers, body: packed });
    return id;
  }
  const end = (id: string) => link.hear(PHONE, { type: 'cancel', id });
  const watch = (tab = 't1') => ask('GET', `/v1/browser/live?session=${chat.id}&tab=${tab}`);

  it('shows the tab the phone asks for, until it stops looking', async () => {
    const id = watch('t2');
    await vi.waitFor(() => expect(isCasting).toBe(true));
    void paint('one');
    await vi.waitFor(() => expect(seen(id)).toEqual(['tabs, t2', 'one']));
    const small = expect.objectContaining({ maxWidth: 1024, maxHeight: 1024 });
    expect(engine.browser.browsers.screencast).toHaveBeenCalledWith(
      tabs[1],
      expect.anything(),
      small,
    );
    await end(id);
    await vi.waitFor(() => expect(isCasting).toBe(false));
  });

  it('sends the newest frame, once the phone has the one before', async () => {
    const id = watch();
    await vi.waitFor(() => expect(isCasting).toBe(true));
    receipts = [];
    void paint('one');
    await vi.waitFor(() => expect(seen(id)).toContain('one'));
    // Chrome leaves frames out while it waits, and never makes up for them.
    await paint('two');
    await paint('three');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(seen(id)).toEqual(['tabs, t1', 'one']);
    for (const receive of receipts.splice(0)) receive();
    await vi.waitFor(() => expect(seen(id)).toEqual(['tabs, t1', 'one', 'three']));
    for (const receive of receipts.splice(0)) receive();
    await end(id);
  });

  it('leaves the relay room for the chats', async () => {
    const id = watch();
    await vi.waitFor(() => expect(isCasting).toBe(true));
    const before = about(id).length;
    const sentAt: number[] = [];
    const { send } = link;
    vi.spyOn(link, 'send').mockImplementation((peer, message) => {
      const sent = send(peer, message);
      if (about(id).length > sentAt.length + before) sentAt.push(Date.now());
      return sent;
    });
    void paint('one').then(() => paint('two'));
    await vi.waitFor(() => expect(seen(id)).toEqual(['tabs, t1', 'one', 'two']));
    const [one = 0, two = 0] = sentAt;
    // A timer may be a moment early.
    expect(two - one).toBeGreaterThan(140);
    await end(id);
  });

  it('says that it is still there while nothing changes on the page', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const id = watch();
      await vi.waitFor(() => expect(seen(id)).toEqual(['tabs, t1']));
      const before = about(id).length;
      await vi.advanceTimersByTimeAsync(31_000);
      await vi.waitFor(() => expect(about(id)).toHaveLength(before + 1));
      expect(about(id).at(-1)).toMatchObject({ type: 'part', more: true });
      await end(id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('goes on beside the events, and only once', async () => {
    const events = ask('GET', '/v1/events');
    const first = watch();
    await vi.waitFor(() => expect(isCasting).toBe(true));
    const second = watch();
    await vi.waitFor(() => expect(about(first).at(-1)?.type).toBe('cancel'));
    await vi.waitFor(() => expect(seen(second)).toEqual(['tabs, t1']));
    expect(about(events).every(({ type }) => type !== 'cancel')).toBe(true);
    // Looking at the browser alone doesn't count as having the app open.
    expect(engine.phones.isWatching(PHONE)).toBe(true);
    await end(events);
    await vi.waitFor(() => expect(engine.phones.isWatching(PHONE)).toBe(false));
    await end(second);
  });

  it('knows only chats that there are', async () => {
    for (const session of ['', '01JZ0000000000000000000009', '../x']) {
      const id = ask('GET', `/v1/browser/live?session=${session}`);
      expect(await answered(id)).toBe(404);
    }
  });

  it('closes a tab of the chat, and none of another’s', async () => {
    const { browsers } = engine.browser;
    vi.spyOn(browsers, 'tabsOf').mockImplementation((id) =>
      id === chat.id ? { projectId: chat.projectId, tabs } : undefined,
    );
    const closeTab = vi.spyOn(browsers, 'closeTab').mockResolvedValue();
    const close = (session: string, tab: string) =>
      answered(ask('DELETE', `/v1/sessions/${session}/browser/tabs/${tab}`));
    expect(await close('01JZ0000000000000000000009', 't1')).toBe(204);
    expect(await close(chat.id, 'gone')).toBe(204);
    expect(closeTab).not.toHaveBeenCalled();
    expect(await close(chat.id, 't1')).toBe(204);
    expect(closeTab).toHaveBeenCalledExactlyOnceWith(tabs[0]);
    expect(await close('nope', 't1')).toBe(400);
  });

  it('lets go of what ended the handover without a complaint', async () => {
    const press = (tabId: string, inputs: LiveInput[]) =>
      answered(ask('POST', `/v1/sessions/${chat.id}/browser/input`, { tabId, inputs }));
    const enter = { type: 'key', key: 'Enter', code: 'Enter', modifiers: 0 } as const;
    const down: LiveInput = { ...enter, event: 'down', text: '\r' };
    const up: LiveInput = { ...enter, event: 'up', text: '' };
    vi.mocked(engine.browser.browsers.input).mockImplementationOnce(async (tab) => {
      tab.handover = null;
    });
    expect(await press('t2', [down, up])).toBe(204);
    expect(await press('t2', [{ ...tap, event: 'up' }])).toBe(204);
    // A popup that closed itself.
    expect(await press('gone', [up])).toBe(204);
    expect(await press('t2', [up, down])).toBe(409);
    expect(typed).toEqual([]);
  });

  it('takes taps and typing only for a tab of the chat that the user has', async () => {
    const status = (path: string, body: unknown) => answered(ask('POST', path, body));
    const path = `/v1/sessions/${chat.id}/browser/input`;
    const text: LiveInput = { type: 'text', text: 'a' };
    expect(await status(path, { tabId: 't2', inputs: [tap, text] })).toBe(204);
    expect(typed).toEqual([tap, text]);
    expect(await status(path, { tabId: 't1', inputs: [text] })).toBe(409);
    expect(await status(path, { tabId: 'gone', inputs: [text] })).toBe(409);
    const other = '/v1/sessions/01JZ0000000000000000000009/browser/input';
    expect(await status(other, { tabId: 't2', inputs: [text] })).toBe(409);
    expect(await status(path, { tabId: 't2', inputs: Array(101).fill(text) })).toBe(400);
    expect(await status(path, { tabId: 't2', inputs: [{ type: 'eval', code: 'x' }] })).toBe(400);
    // Chrome never answers these, nor what comes after.
    expect(await status(path, { tabId: 't2', inputs: [{ ...tap, x: 1e308 }] })).toBe(400);
    expect(await status(path, { tabId: 't2', inputs: [{ ...tap, y: -1e308 }] })).toBe(400);
    expect(typed).toHaveLength(2);
  });
});
