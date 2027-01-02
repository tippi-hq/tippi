import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DEFAULT_APP_PREFERENCES, DEFAULT_NOTIFICATION_SETTINGS } from '@tippi/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { offeredSubscriptions } from '../src/cli-agents/cli-agents.js';
import { CodexInstall } from '../src/cli-agents/codex-install.js';
import { loadConfig } from '../src/config.js';
import { transaction } from '../src/db/transaction.js';
import { Engine } from '../src/engine.js';
import { newId } from '../src/ids.js';
import { systemTimeZone } from '../src/schedules/rule.js';
import { memoryKeychain } from '../src/secrets/keychain.js';
import { createServer } from '../src/server/server.js';
import { fakeEmbedder } from './fake-embedder.js';
import { fakeRelay } from './fake-relay.js';

const PORT = 4999;
const host = `127.0.0.1:${PORT}`;

describe('engine API v1', () => {
  let engine: Engine;
  let app: NestFastifyApplication;
  let auth: Record<string, string>;
  const relay = fakeRelay();

  beforeAll(async () => {
    const home = mkdtempSync(join(tmpdir(), 'tippi-server-'));
    // Newer than any real Codex, so the user's own never counts; the installer never arrives.
    const neverAnswers = (() => new Promise<Response>(() => undefined)) as typeof fetch;
    writeFileSync(join(home, 'index.html'), '<html>app</html>');
    engine = await Engine.open(loadConfig({ TIPPI_HOME: home, HOME: home, TIPPI_WEB_DIR: home }), {
      keychain: memoryKeychain(),
      embedder: fakeEmbedder().embedder,
      codex: new CodexInstall({ fetchUrl: neverAnswers, version: '999.0.0' }),
      relay: relay.client,
    });
    app = await createServer(engine, PORT);
    await app.listen(PORT, '127.0.0.1');
    auth = { host, authorization: `Bearer ${engine.config.token}` };
  });

  afterAll(async () => {
    await app.close();
    await engine.stop();
  });

  const inject = (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    headers: Record<string, string> = auth,
    payload?: object,
  ) => app.inject({ method, url, headers, payload });

  it('reports health with the API version', async () => {
    const response = await inject('GET', '/v1/health');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, apiVersion: 'v1' });
  });

  it('shows pairing codes, unpairs phones and changes the relay', async () => {
    const phone = 'a'.repeat(43);
    const show = (body?: object) => inject('POST', '/v1/phones/codes', auth, body);
    expect((await show()).statusCode).toBe(400);
    expect((await show({ typed: false })).json()).toMatchObject({ typed: null });
    const codes = await show({ typed: true });
    expect(codes.json()).toMatchObject({ scan: expect.any(String), typed: expect.any(String) });
    relay.links.at(-1)?.use(phone, codes.json().scan);
    await relay.links.at(-1)?.finish(phone);
    expect((await inject('GET', '/v1/phones')).json()).toMatchObject({
      connected: true,
      pairing: 'paired',
      phones: [{ id: phone, name: null }],
    });
    expect((await inject('DELETE', '/v1/phones/codes')).statusCode).toBe(204);
    expect((await inject('DELETE', '/v1/phones/not-an-id')).statusCode).toBe(400);
    expect((await inject('DELETE', `/v1/phones/${phone}`)).statusCode).toBe(204);
    expect((await inject('DELETE', `/v1/phones/${phone}`)).statusCode).toBe(404);

    const set = (url: string) => inject('PUT', '/v1/phones/relay', auth, { url });
    for (const url of [
      'ws://relay.example.com',
      'https://relay.example.com',
      'wss://a.example/x',
      'wss://a.example:99999',
      'wss://me@a.example',
    ]) {
      expect((await set(url)).statusCode).toBe(400);
    }
    expect((await set('wss://relay.example.com/')).statusCode).toBe(204);
    expect((await inject('GET', '/v1/phones')).json().relayUrl).toBe('wss://relay.example.com');

    relay.state.reachable = false;
    expect((await show({ typed: true })).statusCode).toBe(502);
  });

  it('refuses calls without the per-launch token', async () => {
    expect((await inject('GET', '/v1/tasks', { host })).statusCode).toBe(401);
  });

  it('lists tasks, shows the journal and accepts controls', async () => {
    const task = await transaction(engine.db, (tx) =>
      engine.tasks.create(tx, {
        tenantId: engine.tenantId,
        kind: 'none',
        goal: 'g',
        doneWhen: 'd',
        trigger: { kind: 'user' },
        owner: 'user',
        scope: { tools: [], connectors: [] },
        budget: {},
      }),
    );
    const list = await inject('GET', '/v1/tasks');
    expect(list.json()).toEqual([expect.objectContaining({ id: task.id, state: 'created' })]);
    expect(list.json()[0]).not.toHaveProperty('tenantId');
    expect((await inject('POST', `/v1/tasks/${task.id}/pause`)).statusCode).toBe(204);
    expect((await inject('GET', `/v1/tasks/${task.id}`)).json().pausedAt).toEqual(
      expect.any(Number),
    );
    expect((await inject('POST', `/v1/tasks/${task.id}/kill`)).statusCode).toBe(204);
    const journal = await inject('GET', `/v1/tasks/${task.id}/journal`);
    expect(journal.json().map((entry: { kind: string }) => entry.kind)).toEqual([
      'task.paused',
      'task.discarded',
    ]);
  });

  it('validates IDs at the boundary', async () => {
    expect((await inject('GET', '/v1/tasks/not-an-id')).statusCode).toBe(400);
    expect((await inject('GET', '/v1/tasks?limit=5000')).statusCode).toBe(400);
  });
  it('lists the suggested roles and hires an agent into a greeting', async () => {
    const roles = await inject('GET', '/v1/roles');
    expect(roles.json().filter((role: { lead: boolean }) => role.lead)).toHaveLength(2);
    const hired = await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' });
    expect(hired.statusCode).toBe(201);
    const { agent, session } = hired.json();
    expect(agent).toMatchObject({ roleId: 'content-writer', status: 'active' });
    const messages = await inject('GET', `/v1/sessions/${session.id}/messages`);
    expect(messages.json()).toEqual([expect.objectContaining({ author: 'agent' })]);
    expect((await inject('POST', '/v1/agents', auth, { roleId: 'nope' })).statusCode).toBe(400);
  });

  it('marks a chat read, and refuses one that does not exist', async () => {
    const { session } = (
      await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' })
    ).json();
    expect((await inject('POST', `/v1/sessions/${session.id}/seen`)).statusCode).toBe(204);
    const sessions = (await inject('GET', '/v1/sessions')).json();
    expect(sessions.find((each: { id: string }) => each.id === session.id)).toMatchObject({
      unread: false,
    });
    expect((await inject('POST', `/v1/sessions/${newId()}/seen`)).statusCode).toBe(404);
  });

  it('renames and archives a chat, then takes no messages in it', async () => {
    const { session } = (
      await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' })
    ).json();
    const url = `/v1/sessions/${session.id}`;
    const updated = await inject('PATCH', url, auth, { title: ' Launch plan ', archived: true });
    expect(updated.json()).toMatchObject({ title: 'Launch plan', archivedAt: expect.any(Number) });
    // Still listed, marked, for an open tab of it.
    expect((await inject('GET', '/v1/sessions')).json()).toContainEqual(updated.json());
    const sent = await inject('POST', `${url}/messages`, auth, { content: 'Hi', attachments: [] });
    expect(sent.statusCode).toBe(409);
    expect((await inject('PATCH', url, auth, { title: ' ' })).statusCode).toBe(400);
    expect((await inject('PATCH', url, auth, { archive: false })).statusCode).toBe(400);
    expect(
      (await inject('PATCH', `/v1/sessions/${newId()}`, auth, { archived: true })).statusCode,
    ).toBe(404);
  });

  it('deletes a chat, archived or not, and refuses one that does not exist', async () => {
    const { session } = (
      await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' })
    ).json();
    const url = `/v1/sessions/${session.id}`;
    await inject('PATCH', url, auth, { archived: true });
    expect((await inject('DELETE', url)).statusCode).toBe(204);
    const sessions = (await inject('GET', '/v1/sessions')).json();
    expect(sessions.map((each: { id: string }) => each.id)).not.toContain(session.id);
    expect((await inject('GET', `${url}/messages`)).statusCode).toBe(404);
    expect((await inject('DELETE', url)).statusCode).toBe(404);
  });

  it('pins a chat, and says why an archived one can’t be (#17)', async () => {
    const { session } = (
      await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' })
    ).json();
    const url = `/v1/sessions/${session.id}`;
    const pinned = await inject('PATCH', url, auth, { pinned: true });
    expect(pinned.json().pinnedAt).toEqual(expect.any(Number));
    await inject('PATCH', url, auth, { archived: true });
    const refused = await inject('PATCH', url, auth, { pinned: true });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toContain('Unarchive it to pin it');
    expect((await inject('PATCH', url, auth, { pined: true })).statusCode).toBe(400);
  });

  it('assigns a chat to another agent, and refuses one that can’t take it', async () => {
    const hire = async () =>
      (await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' })).json();
    const [{ session }, { agent }] = [await hire(), await hire()];
    const url = `/v1/sessions/${session.id}/agent`;
    const assigned = await inject('PUT', url, auth, { agentId: agent.id });
    expect(assigned.json()).toMatchObject({ agentId: agent.id, pendingAgentId: null });
    const messages = (await inject('GET', `/v1/sessions/${session.id}/messages`)).json();
    expect(messages.at(-1).parts).toEqual([
      { type: 'chat-assigned', from: session.agentId, to: agent.id, picked: true, taken: true },
    ]);
    expect((await inject('PUT', url, auth, { agentId: newId() })).statusCode).toBe(409);
    expect((await inject('PUT', url, auth, {})).statusCode).toBe(400);
    // Until the new agent has the chat, a message is to be sent again, not given up on.
    const pending = { agentId: session.agentId, picked: newId() };
    await transaction(engine.db, (tx) =>
      engine.chat.setPendingAssignment(tx, engine.tenantId, session.id, pending),
    );
    const sent = await inject('POST', `/v1/sessions/${session.id}/messages`, auth, {
      content: 'Hi',
    });
    expect(sent.statusCode).toBe(423);
    const nowhere = `/v1/sessions/${newId()}/agent`;
    expect((await inject('PUT', nowhere, auth, { agentId: agent.id })).statusCode).toBe(404);
  });

  it('stops a chat, and refuses one that does not exist', async () => {
    const { session } = (
      await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' })
    ).json();
    expect((await inject('POST', `/v1/sessions/${session.id}/stop`)).statusCode).toBe(204);
    expect((await inject('POST', `/v1/sessions/${newId()}/stop`)).statusCode).toBe(404);
  });

  it('lets the user view, search, add, edit and delete memories', async () => {
    const { agent } = (
      await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' })
    ).json();
    const added = await inject('POST', '/v1/memories', auth, {
      agentId: agent.id,
      kind: 'preference',
      subject: 'Sarah',
      content: 'Prefers morning meetings',
    });
    expect(added.statusCode).toBe(201);
    const memory = added.json();
    expect(memory).toMatchObject({ agentId: agent.id, source: { userEdited: true } });

    const search = await inject('GET', `/v1/memories?agentId=${agent.id}&q=early%20calls`);
    expect(search.json()).toEqual([expect.objectContaining({ id: memory.id })]);
    expect((await inject('GET', '/v1/memories?q=sarah')).json()).toHaveLength(1);

    const shared = await inject('PATCH', `/v1/memories/${memory.id}`, auth, { agentId: null });
    expect(shared.json()).toMatchObject({ agentId: null, content: 'Prefers morning meetings' });

    expect((await inject('DELETE', `/v1/memories/${memory.id}`)).statusCode).toBe(204);
    expect((await inject('DELETE', `/v1/memories/${memory.id}`)).statusCode).toBe(404);
    expect((await inject('GET', '/v1/memories')).json()).toEqual([]);
  });

  it('makes, archives and deletes projects, with clear errors for what is refused', async () => {
    const made = await inject('POST', '/v1/projects', auth, { name: 'Website', icon: 'rocket' });
    expect(made.statusCode).toBe(201);
    const project = made.json();
    expect((await inject('POST', '/v1/projects', auth, { name: 'WEBSITE' })).statusCode).toBe(409);
    expect((await inject('POST', '/v1/projects', auth, { name: ' ' })).statusCode).toBe(400);
    for (const icon of ['Rocket', '🚀', 'rocket-', '']) {
      expect((await inject('POST', '/v1/projects', auth, { name: 'Y', icon })).statusCode).toBe(
        400,
      );
    }
    expect(
      (await inject('POST', '/v1/projects', auth, { name: 'X', folders: ['/no/such/folder'] }))
        .statusCode,
    ).toBe(400);
    const listed = (await inject('GET', '/v1/projects')).json();
    expect(listed.map((each: { name: string }) => each.name)).toContain('Website');
    const general = listed.find((each: { isDefault: boolean }) => each.isDefault);
    expect((await inject('DELETE', `/v1/projects/${general.id}`)).statusCode).toBe(409);

    const hired = await inject('POST', '/v1/agents', auth, {
      roleId: 'content-writer',
      projectId: project.id,
    });
    const chatThere = hired.json().session.id;
    const archived = await inject('POST', `/v1/projects/${project.id}/archive`);
    expect(archived.json().archivedAt).toEqual(expect.any(Number));
    // Its chats are read-only too: not renamed, archived or deleted.
    expect(
      (await inject('PATCH', `/v1/sessions/${chatThere}`, auth, { title: 'New' })).statusCode,
    ).toBe(409);
    expect((await inject('DELETE', `/v1/sessions/${chatThere}`)).statusCode).toBe(409);
    expect(
      (await inject('PATCH', `/v1/projects/${project.id}`, auth, { name: 'Site' })).statusCode,
    ).toBe(409);
    expect((await inject('POST', `/v1/projects/${project.id}/unarchive`)).statusCode).toBe(200);
    expect((await inject('DELETE', `/v1/projects/${project.id}`)).statusCode).toBe(204);
    expect(
      (await inject('PATCH', `/v1/projects/${project.id}`, auth, { name: 'Site' })).statusCode,
    ).toBe(404);
    expect((await inject('GET', '/v1/search?q=')).statusCode).toBe(400);
    expect((await inject('GET', '/v1/search?q=website')).statusCode).toBe(200);
  });

  it('validates memory input', async () => {
    const valid = { agentId: null, kind: 'fact', content: 'A fact' };
    expect(
      (await inject('POST', '/v1/memories', auth, { ...valid, content: ' ' })).statusCode,
    ).toBe(400);
    expect(
      (await inject('POST', '/v1/memories', auth, { ...valid, kind: 'secret' })).statusCode,
    ).toBe(400);
    const unknownAgent = { ...valid, agentId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' };
    expect((await inject('POST', '/v1/memories', auth, unknownAgent)).statusCode).toBe(400);
    expect((await inject('GET', '/v1/memories?limit=0')).statusCode).toBe(400);
    expect(
      (await inject('PATCH', '/v1/memories/01ARZ3NDEKTSV4RRFFQ69G5FAV', auth, { content: 'x' }))
        .statusCode,
    ).toBe(404);
  });

  it('keeps the notification settings and validates them', async () => {
    const settings = await inject('GET', '/v1/notifications/settings');
    expect(settings.json()).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    const quiet = { ...DEFAULT_NOTIFICATION_SETTINGS, sound: true, desktop: false };
    expect((await inject('PUT', '/v1/notifications/settings', auth, quiet)).statusCode).toBe(204);
    expect((await inject('GET', '/v1/notifications/settings')).json()).toEqual(quiet);
    const missingType = { ...quiet, types: { approval: true } };
    expect((await inject('PUT', '/v1/notifications/settings', auth, missingType)).statusCode).toBe(
      400,
    );
  });

  it('keeps the app preferences and validates them', async () => {
    expect((await inject('GET', '/v1/preferences')).json()).toEqual(DEFAULT_APP_PREFERENCES);
    const large = { ...DEFAULT_APP_PREFERENCES, textSize: 'large' };
    const changed = await inject('PATCH', '/v1/preferences', auth, { textSize: 'large' });
    expect(changed.json()).toEqual(large);
    expect((await inject('GET', '/v1/preferences')).json()).toEqual(large);
    for (const wrong of [
      { theme: 'blue' },
      { textSize: 'huge' },
      { newChatAgent: 'coder' },
      { sendWith: null },
      { tabs: ['a'] },
    ]) {
      const response = await inject('PATCH', '/v1/preferences', auth, wrong);
      expect(response.statusCode).toBe(400);
    }
    expect((await inject('GET', '/v1/preferences')).json()).toEqual(large);
  });

  it('sends the page with the theme picked, for its first paint', async () => {
    const themeSent = async () => (await inject('GET', '/settings')).headers['set-cookie'];
    expect(await themeSent()).toBe('tippi-theme=system; SameSite=Strict; Path=/');
    await inject('PATCH', '/v1/preferences', auth, { theme: 'dark' });
    expect(await themeSent()).toBe('tippi-theme=dark; SameSite=Strict; Path=/');
  });

  it('reports updates, keeps the install setting, and checks as the user', async () => {
    const status = await inject('GET', '/v1/updates');
    // Outside the Mac app, from a local build, nothing updates.
    expect(status.json()).toMatchObject({ enabled: false, install: 'ask', build: 0 });
    expect(
      (await inject('PUT', '/v1/updates/settings', auth, { install: 'auto' })).statusCode,
    ).toBe(204);
    expect((await inject('GET', '/v1/updates')).json()).toMatchObject({ install: 'auto' });
    expect((await inject('PUT', '/v1/updates/settings', auth, { install: 'now' })).statusCode).toBe(
      400,
    );
    // The user's check is the one that retries a build the app could not start.
    const check = vi.spyOn(engine.updater, 'check');
    expect((await inject('POST', '/v1/updates/check')).statusCode).toBe(204);
    expect(check).toHaveBeenCalledWith(true);
  });

  it('lists connectors and asks for a Composio key before connecting', async () => {
    expect((await inject('GET', '/v1/connectors')).json()).toEqual([]);
    expect((await inject('GET', '/v1/connectors/composio')).json()).toEqual({ hasKey: false });
    const connect = await inject('POST', '/v1/connectors/composio/connect', auth, {
      toolkit: 'gmail',
    });
    expect(connect.statusCode).toBe(400);
    expect(connect.json()).toMatchObject({ error: 'Add your Composio API key first' });
    const authConfigs = (toolkit: string) =>
      inject('GET', `/v1/connectors/composio/toolkits/${toolkit}/auth-configs`);
    expect((await authConfigs('gmail')).json()).toMatchObject({
      error: 'Add your Composio API key first',
    });
    // Composio would take a list, and answer for both.
    expect((await authConfigs('gmail,slack')).body).toContain('expected a toolkit slug');
    const badServer = await inject('POST', '/v1/connectors/mcp', auth, {
      transport: 'http',
      name: 'x',
      url: 'file:///etc/passwd',
    });
    expect(badServer.statusCode).toBe(400);
  });

  it('offers the user’s auth configs, and connects with the one they choose', async () => {
    const choices = [{ id: 'ac_1', name: 'Work' }];
    const list = vi.spyOn(engine.connectors, 'authConfigChoices').mockResolvedValue(choices);
    const connect = vi
      .spyOn(engine.connectors, 'connect')
      .mockRejectedValue(new Error('far enough'));
    try {
      const offered = await inject('GET', '/v1/connectors/composio/toolkits/gmail/auth-configs');
      expect(offered.statusCode).toBe(200);
      expect(offered.json()).toEqual(choices);
      const choice = { toolkit: 'gmail', authConfigId: 'ac_1' };
      await inject('POST', '/v1/connectors/composio/connect', auth, choice);
      expect(connect).toHaveBeenCalledWith(engine.tenantId, 'gmail', { authConfigId: 'ac_1' });
    } finally {
      list.mockRestore();
      connect.mockRestore();
    }
  });

  it('takes a connector’s sign-in back from the browser, which has no session', async () => {
    const back = (query: string) =>
      inject('GET', `/connectors/sign-in${query}`, { host: `localhost:${PORT}` });
    const unknown = await back('?state=%3Cscript%3E&code=stolen');
    expect(unknown.statusCode).toBe(200);
    expect(unknown.headers['content-type']).toContain('text/html');
    expect(unknown.headers['content-security-policy']).toContain("default-src 'none'");
    expect(unknown.body).toContain('The sign-in didn’t work');
    expect(unknown.body).not.toContain('script>');
    expect((await back('')).body).toContain('The sign-in didn’t work');
  });

  it('offers a phone only the subscriptions its computer can use', async () => {
    const others = ['claude-code', 'codex', 'antigravity'];
    expect(offeredSubscriptions('darwin')).toEqual([...others, 'opencode']);
    expect(offeredSubscriptions('win32')).toEqual(others);
    const answer = await inject('GET', '/v1/models/subscriptions');
    expect(answer.json()).toEqual(offeredSubscriptions());
  });

  it('starts installing Codex when it is added, and says so', async () => {
    expect((await inject('GET', '/v1/models/codex')).json()).toEqual({ state: 'missing' });
    const added = await inject('POST', '/v1/models/sources', auth, { kind: 'codex' });
    expect(added.statusCode).toBe(201);
    expect((await inject('GET', '/v1/models/codex')).json()).toMatchObject({
      state: 'downloading',
    });
    const again = await inject('POST', '/v1/models/codex/download');
    expect(again.statusCode).toBe(202);
    expect(again.json()).toMatchObject({ state: 'downloading' });
  });

  it('follows a sign-in from its start, and forgets one that is cancelled', async () => {
    expect((await inject('GET', '/v1/models/sign-in/openrouter')).json()).toEqual({
      state: 'idle',
    });
    const started = await inject('POST', '/v1/models/sign-in', auth, { kind: 'openrouter' });
    expect(started.statusCode).toBe(202);
    await vi.waitFor(async () =>
      expect((await inject('GET', '/v1/models/sign-in/openrouter')).json()).toMatchObject({
        state: 'signing-in',
        url: expect.stringContaining('https://openrouter.ai/auth?'),
      }),
    );
    expect((await inject('DELETE', '/v1/models/sign-in/openrouter')).statusCode).toBe(204);
    expect((await inject('GET', '/v1/models/sign-in/openrouter')).json()).toEqual({
      state: 'idle',
    });
    expect((await inject('POST', '/v1/models/sign-in', auth, { kind: 'openai' })).statusCode).toBe(
      400,
    );
  });

  it('shows where projects live, the sandbox and snapshot storage, and runs terminal commands sandboxed', async () => {
    const settings = await inject('GET', '/v1/workspace-settings');
    expect(settings.statusCode).toBe(200);
    expect(settings.json()).toMatchObject({
      folder: join(engine.config.userHome, 'tippi'),
      snapshots: { bytes: 0 },
    });
    if (process.platform !== 'darwin') return;
    expect(settings.json().sandbox).toEqual({ available: true, name: 'seatbelt', problem: null });

    const hired = await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' });
    const { projectId } = hired.json().session;
    const ran = await inject('POST', `/v1/projects/${projectId}/sandbox/run`, auth, {
      command: `echo hi > made.txt && cat made.txt && ! ls "${engine.config.home}"`,
    });
    expect(ran.json()).toMatchObject({ exitCode: 0, output: expect.stringContaining('hi') });
    // The user's own command can be undone too.
    if (await engine.snapshots.available()) {
      const [latest] = await engine.snapshots.list(projectId);
      expect(latest?.label).toBe(
        `terminal: echo hi > made.txt && cat made.txt && ! ls "${engine.config.home}"`,
      );
    }
  });

  it('streams events over the socket only with the token', async () => {
    const url = `ws://${host}/v1/events`;
    const refused = new WebSocket(url);
    const status = await new Promise((resolve) =>
      refused.on('unexpected-response', (_request, response) => resolve(response.statusCode)),
    );
    expect(status).toBe(401);

    const socket = new WebSocket(url, { headers: { authorization: auth.authorization ?? '' } });
    await new Promise((resolve, reject) => {
      socket.on('open', resolve);
      socket.on('error', reject);
    });
    const received = new Promise((resolve) =>
      socket.on('message', (data) => resolve(JSON.parse(String(data)))),
    );
    await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' });
    expect(await received).toMatchObject({
      type: 'session',
      session: { title: 'Getting started with Wren' },
    });
    socket.close();
  });

  it('shows a chat’s browser tabs over the live view socket, only with the token', async () => {
    const { session } = (
      await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' })
    ).json();
    const url = `ws://${host}/v1/browser/live?session=${session.id}`;
    const statusOf = (socket: WebSocket) =>
      new Promise((resolve) =>
        socket.on('unexpected-response', (_request, response) => resolve(response.statusCode)),
      );
    expect(await statusOf(new WebSocket(url))).toBe(401);
    const headers = { authorization: auth.authorization ?? '' };
    expect(
      await statusOf(new WebSocket(`ws://${host}/v1/browser/live?session=${newId()}`, { headers })),
    ).toBe(404);

    const socket = new WebSocket(url, { headers });
    const first = new Promise((resolve, reject) => {
      socket.on('message', (data) => resolve(JSON.parse(String(data))));
      socket.on('error', reject);
    });
    expect(await first).toEqual({ type: 'tabs', state: 'closed', tabs: [], shown: null });
    socket.close();
  });

  it('reports a project’s browser and stops it', async () => {
    const { session } = (
      await inject('POST', '/v1/agents', auth, { roleId: 'content-writer' })
    ).json();
    const state = await inject('GET', `/v1/projects/${session.projectId}/browser`);
    expect(state.json()).toEqual({ projectId: session.projectId, state: 'closed', tabs: [] });
    expect(
      (await inject('POST', `/v1/projects/${session.projectId}/browser/stop`)).statusCode,
    ).toBe(204);
    expect((await inject('POST', '/v1/browser/stop')).statusCode).toBe(204);
    expect((await inject('GET', '/v1/projects/nope/browser')).statusCode).toBe(400);
    expect((await inject('GET', `/v1/projects/${newId()}/browser`)).statusCode).toBe(404);
  });
});

describe('engine time zone', () => {
  it('reads times in the Mac’s zone, whatever TZ it was started with', async () => {
    const started = process.env.TZ;
    process.env.TZ = 'Pacific/Kiritimati';
    const engine = await Engine.open(loadConfig(testHome('tippi-zone-')), {
      keychain: memoryKeychain(),
      embedder: fakeEmbedder().embedder,
    });
    try {
      await engine.start();
      expect(process.env.TZ).toBe(systemTimeZone());
    } finally {
      await engine.stop();
      if (started === undefined) delete process.env.TZ;
      else process.env.TZ = started;
    }
  });
});

describe('engine shutdown', () => {
  it('closes while the UI is still connected to the event stream', async () => {
    const port = 4997;
    const engine = await Engine.open(loadConfig(testHome('tippi-shutdown-')), {
      keychain: memoryKeychain(),
      embedder: fakeEmbedder().embedder,
    });
    const app = await createServer(engine, port);
    await app.listen(port, '127.0.0.1');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/events`, {
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${engine.config.token}` },
    });
    await new Promise((resolve) => socket.once('open', resolve));
    // Before, the server waited for this socket and the socket waited for the server: the engine
    // logged that it was stopping while its queue went on running jobs.
    const closed = await Promise.race([
      app.close().then(() => 'closed'),
      new Promise((resolve) => setTimeout(() => resolve('hung'), 3000)),
    ]);
    await engine.stop();
    expect(closed).toBe('closed');
  });
});

/** Engine and project folders in a fresh temporary folder, never the user's own. */
function testHome(prefix: string): { TIPPI_HOME: string; HOME: string } {
  const home = mkdtempSync(join(tmpdir(), prefix));
  return { TIPPI_HOME: home, HOME: home };
}
