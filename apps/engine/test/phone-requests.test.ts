import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { type Approval, WebUi } from '@tippi/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../src/config.js';
import { Engine } from '../src/engine.js';
import { PhoneStore } from '../src/phones/phone-store.js';
import { memoryKeychain } from '../src/secrets/keychain.js';
import { createServer } from '../src/server/server.js';
import { fakeEmbedder } from './fake-embedder.js';
import { type FakeLink, fakeRelay } from './fake-relay.js';

const PORT = 45_679;
const PHONE = 'a'.repeat(43);
const pendingApproval = (): Approval => ({
  id: '01JZ0000000000000000000006',
  sessionId: '01JZ0000000000000000000001',
  taskId: '01JZ0000000000000000000004',
  agentId: '01JZ0000000000000000000002',
  action: {
    tool: 'send_note',
    actionType: 'note.send',
    label: 'Send a note',
    input: {},
    covers: [],
    refusedBy: [],
    once: false,
    always: 'chat',
  },
  status: 'pending',
  alwaysIn: null,
  createdAt: 1,
  decidedAt: null,
});
const Message = z.object({
  type: z.string(),
  id: z.string().optional(),
  status: z.number().optional(),
  n: z.number().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().optional(),
  more: z.boolean().optional(),
});

describe('the engine’s API for a paired phone', () => {
  let engine: Engine;
  let app: NestFastifyApplication;
  let link: FakeLink;
  const relay = fakeRelay();
  /** The keys that phones were woken with. */
  const woken: string[] = [];

  beforeAll(async () => {
    const home = mkdtempSync(join(tmpdir(), 'tippi-phone-'));
    const web = join(home, 'web');
    mkdirSync(join(web, '_nuxt'), { recursive: true });
    writeFileSync(join(web, 'index.html'), '<html>app</html>');
    writeFileSync(join(web, '_nuxt', 'a.js'), 'run()');
    engine = await Engine.open(loadConfig({ TIPPI_HOME: home, HOME: home, TIPPI_WEB_DIR: web }), {
      keychain: memoryKeychain(),
      embedder: fakeEmbedder().embedder,
      relay: relay.client,
      wakePhone: async (key) => {
        woken.push(key);
        return 'sent';
      },
      isAtComputer: async () => false,
    });
    await engine.start();
    app = await createServer(engine, PORT);
    await app.init();
    await pair(PHONE);
  });

  async function pair(phone: string): Promise<void> {
    const { scan } = await engine.phones.showCodes({ typed: false });
    const open = relay.links.at(-1);
    if (!open) throw new Error('The engine has not connected');
    link = open;
    link.use(phone, scan);
    await link.finish(phone);
  }

  afterAll(async () => {
    await app.close();
    await engine.stop();
  });

  const about = (id: string) =>
    link.sent.map(({ message }) => Message.parse(message)).filter((message) => message.id === id);
  const textOf = (id: string) =>
    about(id)
      .map(({ body }) => (body ? String(inflateRawSync(Buffer.from(body, 'base64'))) : ''))
      .join('');

  function ask(method: string, path: string, body?: unknown, headers = {}): string {
    const isBytes = Buffer.isBuffer(body);
    const type = isBytes ? 'application/octet-stream' : 'application/json';
    const id = randomBytes(16).toString('base64url');
    void link.hear(PHONE, {
      type: 'request',
      id,
      method,
      path,
      headers: { ...(body !== undefined && { 'content-type': type }), ...headers },
      body: body && deflateRawSync(isBytes ? body : JSON.stringify(body)).toString('base64'),
    });
    return id;
  }

  async function fetched(method: string, path: string, body?: unknown, headers = {}) {
    const id = ask(method, path, body, headers);
    const last = await vi.waitFor(() => {
      const message = about(id).at(-1);
      if (!message || message.more) throw new Error('Not complete yet');
      return message;
    });
    const [first] = about(id);
    return { status: first?.status, headers: first?.headers ?? {}, text: textOf(id), last };
  }

  /** Called when whoever listens to the engine's events next stops. */
  function watchNextSubscriber() {
    const subscribe = engine.events.subscribe.bind(engine.events);
    const unsubscribed = vi.fn();
    vi.spyOn(engine.events, 'subscribe').mockImplementationOnce((listener) => {
      const unsubscribe = subscribe(listener);
      return () => {
        unsubscribed();
        unsubscribe();
      };
    });
    return unsubscribed;
  }

  it('reads and changes things like the web UI on the computer', async () => {
    const health = await fetched('GET', '/v1/health');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.text)).toMatchObject({ ok: true });
    const saved = await fetched('PATCH', '/v1/preferences', { theme: 'dark' });
    expect(saved.status).toBeLessThan(300);
    expect(JSON.parse((await fetched('GET', '/v1/preferences')).text)).toMatchObject({
      theme: 'dark',
    });
  });

  it('serves the web UI with its policy, and without a cookie', async () => {
    const page = await fetched('GET', '/');
    expect(page).toMatchObject({ status: 200, text: '<html>app</html>' });
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    expect(page.headers).not.toHaveProperty('set-cookie');
  });

  it('lists the files of the web UI, to check a copy against', async () => {
    const { policy, files } = WebUi.parse(JSON.parse((await fetched('GET', '/v1/web-ui')).text));
    expect(policy).toBe((await fetched('GET', '/')).headers['content-security-policy']);
    expect(files.map(({ path, type, size }) => ({ path, type, size }))).toEqual([
      { path: '/_nuxt/a.js', type: 'text/javascript; charset=utf-8', size: 5 },
      { path: '/index.html', type: 'text/html; charset=utf-8', size: 16 },
    ]);
    expect(files[0]?.sha256).toBe(
      '02fcae88bd120f599563734dc51f95daea3e96193a44c16bcad5a646de82ac94',
    );
  });

  it.each([
    ['GET', '/v1/phones'],
    ['POST', '/v1/phones/codes'],
    ['PUT', '/v1/phones/relay'],
    ['DELETE', `/v1/phones/${PHONE}`],
    ['POST', '/v1/%70hones/codes'],
    ['POST', '/v1/agents/../phones/codes'],
    ['POST', '//v1/phones/codes'],
    ['POST', '/v1/phones/codes?x=1'],
    ['POST', '/mcp'],
    ['GET', '/%6dcp'],
  ])('refuses what only the computer may do: %s %s', async (method, path) => {
    const { status } = await fetched(method, path, method === 'GET' ? undefined : { typed: true });
    expect([403, 404]).toContain(status);
    expect((await engine.phones.status()).pairing).toBe('paired');
  });

  it('never takes a phone’s word for who it is', async () => {
    const headers = {
      'x-tippi-phone': '',
      host: 'evil.example',
      cookie: 'a=b',
      origin: 'http://x',
    };
    expect((await fetched('GET', '/v1/phones', undefined, headers)).status).toBe(403);
    expect((await fetched('GET', '/v1/health', undefined, headers)).status).toBe(200);
  });

  it('wakes a phone that asked for it, tells it the news, and keeps its key to itself', async () => {
    const phone = '/v1/notifications/phone';
    const types = { approval: true, error: true, finished: false, scheduled: true };
    expect((await fetched('PUT', `${phone}/settings`, { types })).status).toBe(204);
    const settings = async () => JSON.parse((await fetched('GET', `${phone}/settings`)).text);
    expect(await settings()).toEqual({ types, canWake: false });
    const key = 'k'.repeat(43);
    expect((await fetched('PUT', `${phone}/key`, { key: 'short' })).status).toBe(400);
    expect((await fetched('PUT', `${phone}/key`, { key })).status).toBe(204);
    expect((await fetched('GET', `${phone}/key`)).status).toBe(404);
    expect(await settings()).toEqual({ types, canWake: true });

    const approval = pendingApproval();
    engine.events.emit({ tenantId: engine.tenantId, event: { type: 'approval', approval } });
    await vi.waitFor(() => expect(woken).toEqual([key]), 3000);
    const news = JSON.parse((await fetched('GET', `${phone}/news`)).text);
    const id = expect.stringMatching(`^approval:${approval.id}:`);
    expect(news).toMatchObject({ notices: [{ id, body: 'Send a note' }], withdrawn: [] });
    const told = { shown: [news.notices[0].id], withdrawn: [] };
    expect((await fetched('POST', `${phone}/news/told`, told)).status).toBe(204);
    expect(JSON.parse((await fetched('GET', `${phone}/news`)).text).notices).toEqual([]);

    expect((await fetched('DELETE', `${phone}/key`)).status).toBe(204);
    expect(await engine.phoneStore.wakeable()).toEqual([]);
    // Nobody else has news or a key.
    const authorization = `Bearer ${engine.config.token}`;
    const headers = { host: `127.0.0.1:${PORT}`, authorization };
    const server = app.getHttpAdapter().getInstance();
    const local = await server.inject({ method: 'GET', url: `${phone}/news`, headers });
    expect(local.statusCode).toBe(404);
  });

  it('sends events as they happen', async () => {
    const id = ask('GET', '/v1/events');
    await vi.waitFor(() => expect(about(id)).toHaveLength(1));
    const event = { type: 'session.deleted' as const, sessionId: 'a' };
    engine.events.emit({ tenantId: 'someone else', event });
    // About the other phones, which this one may not know.
    const status = await engine.phones.status();
    engine.events.emit({ tenantId: engine.tenantId, event: { type: 'phones', status } });
    engine.events.emit({ tenantId: engine.tenantId, event });
    await vi.waitFor(() => expect(textOf(id)).toBe(`${JSON.stringify(event)}\n`));
    await link.hear(PHONE, { type: 'cancel', id });
  });

  it.each([
    ['the phone cancels', (id: string) => link.hear(PHONE, { type: 'cancel', id })],
    ['the connection drops', async () => link.close()],
  ])('stops listening for events when %s', async (_when, end) => {
    const unsubscribed = watchNextSubscriber();
    const id = ask('GET', '/v1/events');
    await vi.waitFor(() => expect(about(id)).toHaveLength(1));
    expect(unsubscribed).not.toHaveBeenCalled();
    await end(id);
    expect(unsubscribed).toHaveBeenCalled();
    if (link.closed) await pair(PHONE);
  });

  it('stops collecting events for a phone that takes none', async () => {
    const receipt = Promise.withResolvers<void>();
    const send = vi.spyOn(link, 'send').mockReturnValue(receipt.promise);
    const unsubscribed = watchNextSubscriber();
    const id = ask('GET', '/v1/events');
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const event = { type: 'session.deleted' as const, sessionId: 'x'.repeat(100_000) };
    for (let count = 0; count < 40; count++) {
      engine.events.emit({ tenantId: engine.tenantId, event });
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(unsubscribed).toHaveBeenCalled();
    send.mockRestore();
    await link.hear(PHONE, { type: 'cancel', id });
    receipt.resolve();
  });

  it('puts parts together in the order they came, however slow the database is', async () => {
    const { isPaired } = PhoneStore.prototype;
    let wait = 40;
    const slow = vi.spyOn(PhoneStore.prototype, 'isPaired').mockImplementation(async function (
      this: PhoneStore,
      id,
    ) {
      wait -= 10;
      await new Promise((resolve) => setTimeout(resolve, wait));
      return isPaired.call(this, id);
    });
    const id = randomBytes(16).toString('base64url');
    const pack = (text: string) => deflateRawSync(text).toString('base64');
    const start = { method: 'PATCH', path: '/v1/preferences' };
    const headers = { 'content-type': 'application/json' };
    const body = pack('{"theme":');
    void link.hear(PHONE, { type: 'request', id, ...start, headers, body, more: true });
    void link.hear(PHONE, { type: 'part', id, n: 1, body: pack('"light"'), more: true });
    void link.hear(PHONE, { type: 'part', id, n: 2, body: pack('}') });
    await vi.waitFor(() => expect(about(id)[0]?.status).toBe(200));
    slow.mockRestore();
  });

  it('takes a file in pieces, and gives one in parts', async () => {
    const hired = await fetched('POST', '/v1/agents', { roleId: 'content-writer' });
    const { session } = JSON.parse(hired.text);
    const upload = '4d6f1a52-8f6e-4c43-9a51-6f0f3a1c2b3d';
    const piece = (at: number, text: string) =>
      fetched('PUT', `/v1/uploads/${upload}?at=${at}`, Buffer.from(text));
    expect(JSON.parse((await piece(0, 'one ')).text)).toEqual({ size: 4 });
    expect((await piece(9, 'three')).status).toBe(409);
    expect(JSON.parse((await fetched('GET', `/v1/uploads/${upload}`)).text)).toEqual({ size: 4 });
    await piece(4, 'two');
    expect((await fetched('PUT', '/v1/uploads/..%2Fengine.db?at=0', Buffer.from('x'))).status).toBe(
      400,
    );
    const attach = `/v1/sessions/${session.id}/uploads?name=a.txt&upload=${upload}`;
    const attached = JSON.parse((await fetched('POST', attach)).text);
    expect(attached).toMatchObject({ name: 'a.txt', size: 7, mediaType: 'text/plain' });
    expect(JSON.parse((await fetched('POST', attach)).text)).toEqual(attached);

    const url = `/v1/projects/${session.projectId}/content?path=${encodeURIComponent(attached.path)}`;
    const part = await fetched('GET', url, undefined, { range: 'bytes=4-' });
    expect(part).toMatchObject({ status: 206, text: 'two' });
    expect(part.headers['content-range']).toBe('bytes 4-6/7');
  });

  it('sends a phone the first 10 MB of a larger file when it asks for a range', async () => {
    const project = JSON.parse((await fetched('POST', '/v1/projects', { name: 'Ranges' })).text);
    const root = engine.files.root(project.id);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'large.bin'), Buffer.alloc(11 * 1024 * 1024));
    const url = `/v1/projects/${project.id}/content?path=large.bin`;
    const part = await fetched('GET', url, undefined, { range: 'bytes=0-5242879' });
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 0-5242879/${11 * 1024 * 1024}`);
  });

  it('doesn’t read a file that is too large for a phone', async () => {
    const project = JSON.parse((await fetched('POST', '/v1/projects', { name: 'Large' })).text);
    const root = engine.files.root(project.id);
    mkdirSync(root, { recursive: true });
    const path = join(root, 'large.bin');
    writeFileSync(path, Buffer.alloc(10 * 1024 * 1024));
    const url = `/v1/projects/${project.id}/content?path=large.bin`;
    expect((await fetched('GET', url)).status).toBe(200);
    writeFileSync(path, Buffer.alloc(10 * 1024 * 1024 + 1));
    const answer = await fetched('GET', url);
    expect(answer.status).toBe(413);
    // The engine's own words, so it was refused before it was read.
    expect(answer.text).toContain('too large to open here');
  });

  it('says every 30 seconds that nothing happened', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const id = ask('GET', '/v1/events');
    await vi.waitFor(() => expect(about(id)).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(about(id)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(about(id)[1]).toEqual({ type: 'part', id, n: 1, more: true });
    await link.hear(PHONE, { type: 'cancel', id });
    vi.useRealTimers();
  });

  it('answers nothing once the phone is unpaired', async () => {
    // Another one keeps the connection open.
    await pair('b'.repeat(43));
    const events = ask('GET', '/v1/events');
    await vi.waitFor(() => expect(about(events)).not.toHaveLength(0));
    await engine.phones.unpair(PHONE);
    const count = about(events).length;
    const meanwhile = ask('GET', '/v1/health');
    // Until the relay knows too, which ends what the phone asked for once more.
    await vi.waitFor(() => expect(link.unpaired).toEqual([PHONE]));
    expect(link.closed).toBe(false);
    const late = ask('GET', '/v1/health');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([about(meanwhile), about(late), about(events).length]).toEqual([[], [], count]);
  });
});
