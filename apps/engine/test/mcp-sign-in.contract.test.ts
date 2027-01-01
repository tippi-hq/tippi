import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Connectors } from '../src/connectors/connectors.js';
import type { Db } from '../src/db/database.js';
import type { ProjectStore } from '../src/projects/project-store.js';
import { type Keychain, memoryKeychain } from '../src/secrets/keychain.js';
import { Vault } from '../src/secrets/vault.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { COMPOSIO_URL, emptyRegistry, fakeMcpServer, fakeSignInServer } from './fake-connectors.js';
import { testProjects } from './projects-harness.js';

const TENANT = 'tenant';
const RETURN_URL = 'http://localhost:4999/connectors/sign-in';
const KEY_INPUT = { id: 'apiKey', label: 'Tracker API key', secret: true };

describe.each(DATABASE_KINDS)('ready-made MCP connectors (%s)', (kind) => {
  let db: Db;
  let keychain: Keychain;
  let projects: ProjectStore;
  let connectors: Connectors;
  let server: Awaited<ReturnType<typeof fakeSignInServer>>;
  let entry: Record<string, unknown>;
  const clock = { ahead: 0, now: () => Date.now() + clock.ahead };

  const openConnectors = () =>
    new Connectors({
      db,
      projects,
      vault: new Vault(db, keychain, 'test', clock),
      clock,
      composioUrl: COMPOSIO_URL,
      registry: {
        ...emptyRegistry,
        entry: async (id) => ({
          id,
          name: 'Tracker',
          description: 'Tickets',
          category: 'crm',
          logo: 'https://cdn.tippi.dev/registry/logos/tracker.svg',
          url: server.url,
          ...entry,
        }),
      },
      signInReturnUrl: () => RETURN_URL,
    });

  beforeEach(async () => {
    clock.ahead = 0;
    db = await freshDatabase(kind);
    server = await fakeSignInServer();
    entry = {};
    keychain = memoryKeychain();
    projects = testProjects(db, { clock });
    connectors = openConnectors();
  });

  afterEach(async () => {
    await connectors.close();
    await server.close();
    await db.close();
  });

  const connect = () => connectors.connectRegistry(TENANT, { registryId: 'tracker' });

  /** What the browser does: the sign-in page, then back to the engine. */
  const signInAt = (
    signInUrl: string | undefined,
    answer: { code?: string; iss?: string } = {},
  ) => {
    const url = new URL(signInUrl ?? '');
    server.state.challenge = url.searchParams.get('code_challenge') ?? '';
    return connectors.finishSignIn(url.searchParams.get('state') ?? '', {
      code: 'code-1',
      iss: url.origin,
      ...answer,
    });
  };

  const statuses = async () => (await connectors.refresh(TENANT)).map((each) => each.status);

  const context = () => ({
    tenantId: TENANT,
    agentId: null,
    taskId: 'task',
    projectId: null,
    sessionId: null,
    callId: 'call-1',
    signal: new AbortController().signal,
  });

  const lookup = async (input: Record<string, unknown> = { id: '42' }) => {
    const projectId = await projects.defaultProject(TENANT);
    const [tool] = await connectors.toolsFor(TENANT, projectId, ['mcp:tracker']);
    return tool?.run(input, context());
  };

  it('signs in through the browser, then declares the server’s tools', async () => {
    const started = await connect();
    expect(started).toMatchObject({ key: 'mcp:tracker', name: 'Tracker', status: 'pending' });
    expect(started.logo).toBe('https://cdn.tippi.dev/registry/logos/tracker.svg');
    const page = new URL(started.signInUrl ?? '');
    expect(page.pathname).toBe('/authorize');
    expect(page.searchParams.get('redirect_uri')).toBe(RETURN_URL);
    expect(page.searchParams.get('scope')).toBe('read write');
    expect(server.state.registered[0]).toMatchObject({
      client_name: 'tippi',
      redirect_uris: [RETURN_URL],
      token_endpoint_auth_method: 'none',
    });
    expect((await connectors.refresh(TENANT))[0]?.signInUrl).toBe(started.signInUrl);

    expect(await signInAt(started.signInUrl)).toBe(true);
    const [tracker] = await connectors.refresh(TENANT);
    expect(tracker?.status).toBe('active');
    expect(tracker?.signInUrl).toBeUndefined();
    expect(tracker?.permissions.tools.map((tool) => tool.name)).toEqual([
      'tracker_lookup',
      'tracker_create_ticket',
    ]);
    expect(await lookup()).toEqual({ text: 'lookup: {"id":"42"}' });

    const rows = await Promise.all(
      (['connectors', 'secrets'] as const).map((table) =>
        db.kysely.selectFrom(table).selectAll().execute(),
      ),
    );
    expect(JSON.stringify(rows)).not.toMatch(/access-1|refresh-1/);
    await connectors.remove(TENANT, started.id);
    expect(await db.kysely.selectFrom('secrets').selectAll().execute()).toEqual([]);
  });

  it('takes an answer once, and only from the server that was asked', async () => {
    const first = await connect();
    expect(await connectors.finishSignIn('guessed', { code: 'code-1', iss: undefined })).toBe(
      false,
    );
    expect(await statuses()).toEqual(['pending']);
    expect(await signInAt(first.signInUrl, { iss: 'https://other.example' })).toBe(false);
    expect(await statuses()).toEqual(['failed']);
    expect(await signInAt(first.signInUrl)).toBe(false);

    // Trying again takes the failed one's place.
    const second = await connect();
    expect(second.id).toBe(first.id);
    expect(await signInAt(second.signInUrl, { iss: undefined })).toBe(false);
    const third = await connect();
    expect(await signInAt(third.signInUrl, { code: undefined })).toBe(false);
    expect(await signInAt((await connect()).signInUrl)).toBe(true);
    expect(await statuses()).toEqual(['active']);
  });

  it('refuses a sign-in that claims to be another server’s', async () => {
    server.state.issuer = 'https://accounts.example.com';
    await expect(connect()).rejects.toThrow('Tracker’s sign-in isn’t set up correctly');
    expect(await connectors.list(TENANT)).toEqual([]);
  });

  it('counts a sign-in left open as failed', async () => {
    const { signInUrl } = await connect();
    clock.ahead = 11 * 60_000;
    expect(await signInAt(signInUrl)).toBe(false);
    expect(await statuses()).toEqual(['failed']);
  });

  it('renews an expired sign-in once, for all the calls waiting on it', async () => {
    await signInAt((await connect()).signInUrl);
    server.state.token = 'expired-the-last-one';
    const answers = await Promise.all([lookup(), lookup(), lookup()]);
    expect(answers).toHaveLength(3);
    expect(server.state.refreshes).toBe(1);
    // The new refresh token was kept: the first one no longer works.
    server.state.token = 'expired-again';
    await lookup();
    expect(server.state.refreshes).toBe(2);
  });

  it('asks the user to sign in again once the sign-in has ended, keeping the account', async () => {
    const { id, signInUrl } = await connect();
    await signInAt(signInUrl);
    await connectors.setLabel(TENANT, id, 'Work');
    Object.assign(server.state, { token: 'revoked', refreshToken: 'revoked' });
    await expect(lookup()).rejects.toThrow('The user needs to sign in to Tracker');
    expect(await statuses()).toEqual(['failed']);

    Object.assign(server.state, { token: 'access-9', refreshToken: 'refresh-9' });
    const again = await connectors.signIn(TENANT, id);
    expect(again).toMatchObject({ id, label: 'Work', status: 'pending' });
    expect(await signInAt(again.signInUrl)).toBe(true);
    expect(await lookup()).toEqual({ text: 'lookup: {"id":"42"}' });
    expect(await db.kysely.selectFrom('secrets').selectAll().execute()).toHaveLength(1);
  });

  it('signs in to a server that shows its tools to anyone, once a call is refused', async () => {
    server.state.listsToAnyone = true;
    const { id, status } = await connect();
    expect(status).toBe('active');
    await expect(lookup()).rejects.toThrow('The user needs to sign in to Tracker');
    const again = await connectors.signIn(TENANT, id);
    expect(again.status).toBe('pending');
    // What the refused call asked for.
    expect(new URL(again.signInUrl ?? '').searchParams.get('scope')).toBe('read write');
    expect(await signInAt(again.signInUrl)).toBe(true);
    expect(await lookup()).toEqual({ text: 'lookup: {"id":"42"}' });
  });

  it('keeps several accounts of one server, which agents tell apart', async () => {
    await signInAt((await connect()).signInUrl);
    const second = await connect();
    expect(second).toMatchObject({ key: 'mcp:tracker', label: 'Account 2' });
    await signInAt(second.signInUrl);
    const projectId = await projects.defaultProject(TENANT);
    const connectorIds = (await connectors.list(TENANT)).map((each) => each.id);
    await projects.update(TENANT, projectId, { connectorIds });

    await expect(lookup()).rejects.toThrow('Say which Tracker account to use');
    expect(await lookup({ id: '1', connector_account: 'Account 2' })).toEqual({
      text: 'lookup: {"id":"1"}',
    });
  });

  it('asks before a tool that any of the accounts says makes changes', async () => {
    await signInAt((await connect()).signInUrl);
    server.says.lookupReads = false;
    await signInAt((await connect()).signInUrl);
    const projectId = await projects.defaultProject(TENANT);
    const connectorIds = (await connectors.list(TENANT)).map((each) => each.id);
    await projects.update(TENANT, projectId, { connectorIds });
    const tools = await connectors.toolsFor(TENANT, projectId, ['mcp:tracker']);
    expect(tools.map((tool) => [tool.name, tool.external !== undefined])).toEqual([
      ['tracker_lookup', true],
      ['tracker_create_ticket', true],
    ]);
  });

  it('uses a tool only through an account that has it', async () => {
    server.says.canCreate = false;
    await signInAt((await connect()).signInUrl);
    server.says.canCreate = true;
    await signInAt((await connect()).signInUrl);
    const projectId = await projects.defaultProject(TENANT);
    const connectorIds = (await connectors.list(TENANT)).map((each) => each.id);
    await projects.update(TENANT, projectId, { connectorIds });
    const tools = await connectors.toolsFor(TENANT, projectId, ['mcp:tracker']);
    const create = (connector_account: string) => tools[1]?.run({ connector_account }, context());
    await expect(create('account 1')).rejects.toThrow('account 1 can’t do this');
    expect(await create('Account 2')).toEqual({ text: 'create_ticket: {}' });
  });

  it('doesn’t bring back an account disconnected while its sign-in was starting', async () => {
    const { id, signInUrl } = await connect();
    await signInAt(signInUrl, { code: undefined });
    server.state.onRegister = () => connectors.remove(TENANT, id);
    await expect(connectors.signIn(TENANT, id)).rejects.toThrow('Connector not found');
    expect(await connectors.list(TENANT)).toEqual([]);
  });

  it('leaves no sign-in behind when disconnected as it finishes', async () => {
    const { id, signInUrl } = await connect();
    await Promise.all([signInAt(signInUrl), connectors.remove(TENANT, id)]);
    expect(await connectors.list(TENANT)).toEqual([]);
    expect(await db.kysely.selectFrom('secrets').selectAll().execute()).toEqual([]);
  });

  it('lets a sign-in finish that the browser came back from just in time', async () => {
    const { signInUrl } = await connect();
    clock.ahead = 9 * 60_000;
    let meanwhile: string[] = [];
    server.state.onToken = async () => {
      clock.ahead = 11 * 60_000;
      meanwhile = await statuses();
    };
    expect(await signInAt(signInUrl)).toBe(true);
    expect(meanwhile).toEqual(['pending']);
    expect(await statuses()).toEqual(['active']);
  });

  it('offers a sign-in page only while it can still be used', async () => {
    const { signInUrl } = await connect();
    const offered = async () => (await connectors.list(TENANT))[0]?.signInUrl;
    expect(await offered()).toBe(signInUrl);
    clock.ahead = 11 * 60_000;
    expect(await offered()).toBeUndefined();
  });

  it('keeps the newer of two sign-ins, however the older one ends', async () => {
    const { id } = await connect();
    for (const code of ['code-1', 'refused']) {
      let newer: string | undefined;
      server.state.onToken = async () => {
        server.state.onToken = async () => {};
        newer = (await connectors.signIn(TENANT, id)).signInUrl;
      };
      const older = (await connectors.signIn(TENANT, id)).signInUrl;
      expect(await signInAt(older, { code })).toBe(false);
      expect(await statuses()).toEqual(['pending']);
      expect(await signInAt(newer)).toBe(true);
      expect(await statuses()).toEqual(['active']);
      expect(await db.kysely.selectFrom('secrets').selectAll().execute()).toHaveLength(1);
    }
  });

  it('keeps one sign-in when two are started at once', async () => {
    const { id } = await connect();
    const started = await Promise.all([
      connectors.signIn(TENANT, id),
      connectors.signIn(TENANT, id),
    ]);
    const [tracker] = await connectors.refresh(TENANT);
    const replaced = started.find((each) => each.signInUrl !== tracker?.signInUrl);
    expect(await signInAt(replaced?.signInUrl)).toBe(false);
    expect(await statuses()).toEqual(['pending']);
    expect(await signInAt(tracker?.signInUrl)).toBe(true);
    expect(await statuses()).toEqual(['active']);
    expect(await db.kysely.selectFrom('secrets').selectAll().execute()).toHaveLength(1);
  });

  it('renews a new sign-in on its own, while the last one is still being renewed', async () => {
    const { id, signInUrl } = await connect();
    await signInAt(signInUrl);
    await lookup();
    server.state.token = 'access-new';
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    server.state.onToken = () => {
      server.state.onToken = async () => {};
      asked.resolve();
      return answer.promise;
    };
    const before = lookup().catch(() => undefined);
    await asked.promise;
    await signInAt((await connectors.signIn(TENANT, id)).signInUrl);
    server.state.token = 'access-newer';
    const after = lookup();
    // Long enough for the new one's renewal, were it not waiting for the last one's.
    const late = new Promise((resolve) => setTimeout(resolve, 1000, 'still waiting'));
    const first = await Promise.race([after, late]);
    answer.resolve();
    await Promise.allSettled([before, after]);
    expect(first).toEqual({ text: 'lookup: {"id":"42"}' });
    expect(await statuses()).toEqual(['active']);
  });

  it('keeps what changed while a sign-in was starting', async () => {
    const { id, signInUrl } = await connect();
    server.state.onRegister = async () => {
      server.state.onRegister = async () => {};
      await signInAt(signInUrl);
      await connectors.setLabel(TENANT, id, 'Work');
    };
    const again = await connectors.signIn(TENANT, id);
    expect(again).toMatchObject({ label: 'Work', status: 'pending' });
    // The sign-in that finished meanwhile is replaced, and its tokens went with it.
    expect(await db.kysely.selectFrom('secrets').selectAll().execute()).toEqual([]);
    expect(await signInAt(again.signInUrl)).toBe(true);
    expect((await connectors.list(TENANT))[0]).toMatchObject({ label: 'Work', status: 'active' });
  });

  it('gives an agent at work the account as it is now', async () => {
    server.state.listsToAnyone = true;
    const { id } = await connect();
    const projectId = await projects.defaultProject(TENANT);
    const [tool] = await connectors.toolsFor(TENANT, projectId, ['mcp:tracker']);
    const use = () => tool?.run({ id: '42' }, context());
    await expect(use()).rejects.toThrow('The user needs to sign in to Tracker');
    const again = await connectors.signIn(TENANT, id);
    await expect(use()).rejects.toThrow('The user needs to sign in to Tracker');
    expect(await statuses()).toEqual(['pending']);
    await signInAt(again.signInUrl);
    expect(await use()).toEqual({ text: 'lookup: {"id":"42"}' });
    await connectors.remove(TENANT, id);
    await expect(use()).rejects.toThrow('Connector not found');
  });

  it('sends the key the user entered, and says when it is refused', async () => {
    entry = { inputs: [KEY_INPUT], headers: { Authorization: 'Bearer {inputs.apiKey}' } };
    const withKey = (apiKey: string) =>
      connectors.connectRegistry(TENANT, { registryId: 'tracker', inputs: { apiKey } });
    await expect(connect()).rejects.toThrow('Tracker API key is needed');
    await expect(withKey('wrong')).rejects.toThrow('Tracker didn’t accept that key');
    expect(await withKey('access-1')).toMatchObject({ status: 'active' });
    expect(await lookup()).toEqual({ text: 'lookup: {"id":"42"}' });
    server.state.token = 'another';
    await expect(lookup()).rejects.toThrow("Tracker doesn't accept its key");
  });

  it('knows a refused key by what the server says, when it answers 400 as GitHub does', async () => {
    entry = { inputs: [KEY_INPUT], headers: { Authorization: 'Bearer {inputs.apiKey}' } };
    server.state.badTokenStatus = 400;
    const inputs = { apiKey: 'hello' };
    await expect(
      connectors.connectRegistry(TENANT, { registryId: 'tracker', inputs }),
    ).rejects.toThrow('Tracker didn’t accept that key');
    expect(await connectors.list(TENANT)).toEqual([]);
  });

  it('doesn’t take any other 400 for a refused key', async () => {
    entry = { inputs: [KEY_INPUT], headers: { Authorization: 'Bearer {inputs.apiKey}' } };
    const inputs = { apiKey: 'access-1' };
    await connectors.connectRegistry(TENANT, { registryId: 'tracker', inputs });
    Object.assign(server.state, { token: 'another', badTokenStatus: 400, badTokenError: 'odd' });
    await expect(lookup()).rejects.toThrow('Could not connect to the MCP server');
    expect(await statuses()).toEqual(['active']);
  });

  describe('with a key that stops working', () => {
    const withKey = (apiKey: string) =>
      connectors.connectRegistry(TENANT, { registryId: 'tracker', inputs: { apiKey } });
    const secrets = () => db.kysely.selectFrom('secrets').selectAll().execute();

    beforeEach(() => {
      entry = { inputs: [KEY_INPUT], headers: { Authorization: 'Bearer {inputs.apiKey}' } };
    });

    it('takes another in its place, and keeps the account', async () => {
      const { id, hasKey } = await withKey('access-1');
      expect(hasKey).toBe(true);
      await connectors.setLabel(TENANT, id, 'work');
      const projectId = await projects.defaultProject(TENANT);
      const [tool] = await connectors.toolsFor(TENANT, projectId, ['mcp:tracker']);
      const use = () => tool?.run({ id: '42' }, context());

      server.state.token = 'access-2';
      await expect(use()).rejects.toThrow('The user needs to replace it');
      expect(await statuses()).toEqual(['failed']);
      await expect(use()).rejects.toThrow('The user needs to replace it');

      const headers = { Authorization: 'Bearer access-2' };
      await expect(connectors.replaceKey(TENANT, id, { headers })).rejects.toThrow('another kind');
      const wrong = connectors.replaceKey(TENANT, id, { inputs: { apiKey: 'wrong' } });
      await expect(wrong).rejects.toThrow('Tracker didn’t accept that key');
      expect(await statuses()).toEqual(['failed']);

      const replaced = await connectors.replaceKey(TENANT, id, { inputs: { apiKey: 'access-2' } });
      expect(replaced).toMatchObject({ id, label: 'work', status: 'active', hasKey: true });
      expect(await use()).toEqual({ text: 'lookup: {"id":"42"}' });
      expect(await secrets()).toHaveLength(1);
    });

    it('can be given another before it stops, and keeps it if the new one is wrong', async () => {
      const { id } = await withKey('access-1');
      const replace = (apiKey: string) => connectors.replaceKey(TENANT, id, { inputs: { apiKey } });
      await expect(replace('wrong')).rejects.toThrow('Tracker didn’t accept that key');
      expect(await statuses()).toEqual(['active']);
      expect(await lookup()).toEqual({ text: 'lookup: {"id":"42"}' });

      // Connected with the old key already: the next call has to use the new one.
      server.state.token = 'access-2';
      await replace('access-2');
      expect(await lookup()).toEqual({ text: 'lookup: {"id":"42"}' });
    });

    it('doesn’t take the new one for refused when the old one is refused late', async () => {
      const { id } = await withKey('access-1');
      const before = await secrets();
      server.state.token = 'access-2';
      let replacing: Promise<unknown> | undefined;
      server.state.onRefusal = async () => {
        server.state.onRefusal = async () => {};
        clock.ahead += 1;
        // Saved, it goes on to close the old connection, which waits for this very refusal.
        replacing = connectors.replaceKey(TENANT, id, { inputs: { apiKey: 'access-2' } });
        await vi.waitFor(async () => expect(await secrets()).not.toEqual(before));
        expect(await lookup()).toEqual({ text: 'lookup: {"id":"42"}' });
      };
      await expect(lookup()).rejects.toThrow("Tracker doesn't accept its key");
      await replacing;
      expect(await statuses()).toEqual(['active']);
      expect(await lookup()).toEqual({ text: 'lookup: {"id":"42"}' });
    });

    it('is left alone when another account is connected', async () => {
      const { id } = await withKey('access-1');
      server.state.token = 'access-2';
      await expect(lookup()).rejects.toThrow("Tracker doesn't accept its key");
      const other = await withKey('access-2');
      expect(other).toMatchObject({ label: 'Account 2', status: 'active' });
      expect(other.id).not.toBe(id);
      expect(await statuses()).toEqual(['failed', 'active']);
    });

    it('takes new headers for a server the user added', async () => {
      const headers = (token: string) => ({ Authorization: `Bearer ${token}` });
      const { id } = await connectors.addMcpServer(TENANT, {
        transport: 'http',
        name: 'Mine',
        url: server.url,
        headers: headers('access-1'),
      });
      server.state.token = 'access-2';
      await expect(connectors.replaceKey(TENANT, id, { headers: {} })).rejects.toThrow(
        'Mine needs a key',
      );
      const answers = { inputs: { apiKey: 'access-2' } };
      await expect(connectors.replaceKey(TENANT, id, answers)).rejects.toThrow('another kind');
      const replaced = await connectors.replaceKey(TENANT, id, { headers: headers('access-2') });
      expect(replaced).toMatchObject({ id, status: 'active', hasKey: true });
      expect(await secrets()).toHaveLength(1);
    });

    it('can’t be moved to another address', async () => {
      const { port, origin } = new URL(server.url);
      const options = [
        { value: port, label: 'Here' },
        { value: '1', label: 'There' },
      ];
      entry = {
        ...entry,
        url: undefined,
        urlTemplate: server.url.replace(origin, origin.replace(port, '{inputs.region}')),
        inputs: [KEY_INPUT, { id: 'region', label: 'Data centre', secret: false, options }],
      };
      const inputs = { apiKey: 'access-1', region: port };
      const { id } = await connectors.connectRegistry(TENANT, { registryId: 'tracker', inputs });
      await expect(
        connectors.replaceKey(TENANT, id, { inputs: { ...inputs, region: '1' } }),
      ).rejects.toThrow('To use another choice, connect another account');
    });
  });

  it('has no key to replace on an account that is signed in to', async () => {
    const { id, signInUrl } = await connect();
    await signInAt(signInUrl);
    const [account] = await connectors.list(TENANT);
    expect(account).not.toHaveProperty('hasKey');
    await expect(
      connectors.replaceKey(TENANT, id, { inputs: { apiKey: 'access-1' } }),
    ).rejects.toThrow('Tracker has no key to replace');
  });

  describe('with an address per data centre', () => {
    let other: typeof server;
    const choose = ({ url }: { url: string }) =>
      connectors.connectRegistry(TENANT, {
        registryId: 'tracker',
        inputs: { region: new URL(url).port },
      });

    beforeEach(async () => {
      other = await fakeSignInServer();
      const { port, origin } = new URL(server.url);
      const options = [
        { value: port, label: 'Here' },
        { value: new URL(other.url).port, label: 'There' },
      ];
      entry = {
        url: undefined,
        urlTemplate: server.url.replace(origin, origin.replace(port, '{inputs.region}')),
        inputs: [{ id: 'region', label: 'Data centre', secret: false, options }],
      };
    });

    afterEach(() => other.close());

    it('signs in at the one chosen, and at another if the first was wrong', async () => {
      await expect(choose({ url: 'http://localhost:1' })).rejects.toThrow(
        'Data centre has to be one of the choices',
      );
      const wrong = await choose(other);
      expect(wrong).toMatchObject({ status: 'pending', detail: other.url });
      expect(await signInAt(wrong.signInUrl, { code: undefined })).toBe(false);

      const right = await choose(server);
      expect(right).toMatchObject({ id: wrong.id, detail: server.url });
      expect(await signInAt(right.signInUrl)).toBe(true);
      expect(await lookup()).toEqual({ text: 'lookup: {"id":"42"}' });
    });

    it('forgets the first one’s tools', async () => {
      other.state.listsToAnyone = true;
      const wrong = await choose(other);
      expect(wrong.status).toBe('active');
      expect(wrong.permissions.tools).toHaveLength(2);
      await expect(lookup()).rejects.toThrow('The user needs to sign in to Tracker');
      const right = await choose(server);
      expect(right).toMatchObject({ id: wrong.id, status: 'pending', detail: server.url });
      expect(right.permissions.tools).toEqual([]);
      expect(await signInAt(right.signInUrl)).toBe(true);
    });

    it('forgets what the first one asked for, but only once it has moved', async () => {
      const scopeOf = ({ signInUrl }: { signInUrl?: string | undefined }) =>
        new URL(signInUrl ?? '').searchParams.get('scope');
      const down = await fakeSignInServer();
      await down.close();
      const [region] = entry.inputs as { options: object[] }[];
      region?.options.push({ value: new URL(down.url).port, label: 'Down' });
      Object.assign(other.state, { listsToAnyone: true, scope: 'theirs' });
      server.state.listsToAnyone = true;
      const { id } = await choose(other);
      await expect(lookup()).rejects.toThrow('The user needs to sign in to Tracker');

      await expect(choose(down)).rejects.toThrow();
      const stayed = await connectors.signIn(TENANT, id);
      expect(scopeOf(stayed)).toBe('theirs');
      expect(await signInAt(stayed.signInUrl, { code: undefined })).toBe(false);

      const moved = await choose(server);
      expect(moved).toMatchObject({ id, detail: server.url });
      expect(scopeOf(moved)).not.toBe('theirs');
      expect(scopeOf(await connectors.signIn(TENANT, id))).not.toBe('theirs');
    });

    it('retries the account that is there before moving one that was left elsewhere', async () => {
      const left = await choose(other);
      const mine = await choose(server);
      expect(mine.id).not.toBe(left.id);
      await signInAt(mine.signInUrl);
      Object.assign(server.state, { token: 'revoked', refreshToken: 'revoked' });
      await expect(lookup()).rejects.toThrow('The user needs to sign in to Tracker');
      // By now the one that was left can be tried again too.
      clock.ahead = 11 * 60_000;
      expect(await choose(server)).toMatchObject({ id: mine.id, detail: server.url });
    });

    it('keeps an account whose sign-in ended when another is added elsewhere', async () => {
      const first = await choose(server);
      await signInAt(first.signInUrl);
      Object.assign(server.state, { token: 'revoked', refreshToken: 'revoked' });
      await expect(lookup()).rejects.toThrow('The user needs to sign in to Tracker');

      const second = await choose(other);
      expect(second).toMatchObject({ label: 'Account 2', detail: other.url });
      expect(second.id).not.toBe(first.id);
      // Signing in again was started and left, so for now it has no sign-in at all.
      const again = await choose(server);
      expect(again).toMatchObject({ id: first.id, detail: server.url });
      expect(await signInAt(again.signInUrl, { code: undefined })).toBe(false);
      await connectors.remove(TENANT, second.id);
      expect((await choose(other)).id).not.toBe(first.id);
      expect(await choose(server)).toMatchObject({ id: first.id, detail: server.url });
    });

    it('doesn’t move an account that was signed in to meanwhile', async () => {
      const left = await choose(server);
      expect(await signInAt(left.signInUrl, { code: undefined })).toBe(false);
      other.state.onRegister = async () => {
        const { id, signInUrl } = await choose(server);
        expect(id).toBe(left.id);
        expect(await signInAt(signInUrl)).toBe(true);
      };
      await expect(choose(other)).rejects.toThrow('Tracker was just connected. Try again');
      expect(await lookup()).toEqual({ text: 'lookup: {"id":"42"}' });
    });
  });

  it('keeps the master key when a key replaces the only sign-in, in case saving fails', async () => {
    const { id, signInUrl } = await connect();
    await signInAt(signInUrl);
    Object.assign(server.state, { token: 'revoked', refreshToken: 'revoked' });
    await expect(lookup()).rejects.toThrow('The user needs to sign in to Tracker');
    const masterKey = await keychain.get('test');

    // Restarted, the engine hasn't read the master key yet.
    await connectors.close();
    connectors = openConnectors();
    entry = { inputs: [KEY_INPUT], headers: { Authorization: 'Bearer {inputs.apiKey}' } };
    const inputs = { apiKey: 'revoked' };
    const withKey = await connectors.connectRegistry(TENANT, { registryId: 'tracker', inputs });
    expect(withKey).toMatchObject({ id, status: 'active' });
    expect(await keychain.get('test')).toBe(masterKey);
    expect(await db.kysely.selectFrom('secrets').selectAll().execute()).toHaveLength(1);
  });

  it('signs in to a server the user added by URL too', async () => {
    const added = await connectors.addMcpServer(TENANT, {
      transport: 'http',
      name: 'Mine',
      url: server.url,
    });
    expect(added).toMatchObject({ key: `mcp:${added.id}`, status: 'pending' });
    expect(await signInAt(added.signInUrl)).toBe(true);
    expect(await statuses()).toEqual(['active']);
  });

  it('connects a server that wants no sign-in at once', async () => {
    const open = await fakeMcpServer();
    entry = { url: open.url };
    expect(await connect()).toMatchObject({ status: 'active', signInUrl: undefined });
    await connectors.close();
    await open.close();
  });
});
