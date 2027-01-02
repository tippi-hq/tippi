import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemClock } from '../src/clock.js';
import type { Db } from '../src/db/database.js';
import { newId } from '../src/ids.js';
import { ModelStore, UnknownModelError } from '../src/models/model-store.js';
import { memoryKeychain } from '../src/secrets/keychain.js';
import { Vault } from '../src/secrets/vault.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { testSandbox } from './sandbox-harness.js';

// None of the developer's own, wherever it is.
vi.mock('../src/cli-agents/cli-agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/cli-agents/cli-agents.js')>()),
  openCodePath: async () => undefined,
}));

const TENANT = 'tenant';

describe.each(DATABASE_KINDS)('model sources (%s)', (kind) => {
  // A local OpenAI-compatible server stands in for a provider.
  let server: Server;
  let baseUrl = '';
  let db: Db;
  let models: ModelStore;
  let box: ReturnType<typeof testSandbox>;

  const key = (input: { defaultModelId?: string } = {}) => ({
    kind: 'openai-compatible' as const,
    name: 'Local',
    baseUrl,
    apiKey: 'sk-test-key',
    ...input,
  });

  beforeAll(async () => {
    server = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'small' }, { id: 'large' }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`;
  });

  afterAll(() => {
    server.close();
  });

  beforeEach(async () => {
    db = await freshDatabase(kind);
    box = testSandbox(systemClock);
    models = new ModelStore(
      db,
      new Vault(db, memoryKeychain(), 'install', systemClock),
      systemClock,
      box.sandbox,
    );
  });

  afterEach(async () => {
    await db.close();
  });

  it('verifies a key without saving it', async () => {
    expect(await models.verify(key())).toEqual([
      { id: 'large', name: 'large' },
      { id: 'small', name: 'small' },
    ]);
    expect(await models.listSources(TENANT)).toEqual([]);
  });

  it('saves nothing when it is cancelled while the key is being checked', async () => {
    const stop = new AbortController();
    const adding = models.addSource(TENANT, key(), stop.signal);
    stop.abort();
    await expect(adding).rejects.toThrow('aborted');
    expect(await models.listSources(TENANT)).toEqual([]);
  });

  it('saves nothing when it is cancelled while the key is being sealed', async () => {
    const stop = new AbortController();
    const stored = memoryKeychain();
    const keychain = {
      ...stored,
      set: async (account: string, value: string) => {
        stop.abort();
        await stored.set(account, value);
      },
    };
    const store = new ModelStore(
      db,
      new Vault(db, keychain, 'install', systemClock),
      systemClock,
      testSandbox(systemClock).sandbox,
    );
    await expect(store.addSource(TENANT, key(), stop.signal)).rejects.toThrow('aborted');
    expect(await store.listSources(TENANT)).toEqual([]);
    expect(await db.kysely.selectFrom('secrets').selectAll().execute()).toEqual([]);
  });

  it('starts new agents on the chosen model until its source is removed', async () => {
    await models.addSource(TENANT, key());
    const chosen = await models.addSource(TENANT, key({ defaultModelId: 'small' }));
    expect(await models.defaultChain(TENANT)).toEqual([{ sourceId: chosen.id, modelId: 'small' }]);

    const kept = await models.listSources(TENANT);
    const other = kept.find((source) => source.id !== chosen.id)?.id ?? '';
    const project = (chain: unknown) =>
      db.kysely
        .insertInto('projects')
        .values({
          id: 'p1',
          tenant_id: TENANT,
          name: 'Site',
          icon: 'folder',
          instructions: '',
          models: JSON.stringify(chain),
          is_default: 0,
          archived_at: null,
          auto_archive: 1,
          auto_archive_days: 30,
          unarchived_at: null,
          created_at: 1,
          updated_at: 1,
        })
        .execute();
    await project([
      { sourceId: chosen.id, modelId: 'small' },
      { sourceId: other, modelId: 'large' },
    ]);

    await models.removeSource(TENANT, chosen.id);
    const [first] = await models.listSources(TENANT);
    expect(await models.defaultChain(TENANT)).toEqual([{ sourceId: first?.id, modelId: 'large' }]);
    // A project's chain moves on to its backup too.
    const row = await db.kysely.selectFrom('projects').select('models').executeTakeFirst();
    expect(JSON.parse(row?.models ?? '')).toEqual([{ sourceId: other, modelId: 'large' }]);
  });

  it('refuses a default model the source does not offer', async () => {
    await expect(models.addSource(TENANT, key({ defaultModelId: 'huge' }))).rejects.toThrow(
      UnknownModelError,
    );
    expect(await models.listSources(TENANT)).toEqual([]);
  });

  it('forgets its own OpenCode sign-in when that subscription is removed, and only then', async () => {
    const signIn = join(box.dir, 'tippi-home', 'opencode');
    await mkdir(signIn, { recursive: true });
    const id = newId();
    await db.kysely
      .insertInto('model_sources')
      .values({
        id,
        tenant_id: TENANT,
        kind: 'opencode',
        name: 'OpenCode',
        base_url: null,
        secret_id: null,
        created_at: 1,
        updated_at: 1,
      })
      .execute();
    await models.removeSource(TENANT, (await models.addSource(TENANT, key())).id);
    await models.removeSource('another tenant', id);
    expect(existsSync(signIn)).toBe(true);
    // One that couldn't be deleted can be removed again.
    vi.spyOn(box.sandbox, 'forgetOpenCode').mockRejectedValueOnce(new Error('busy'));
    await expect(models.removeSource(TENANT, id)).rejects.toThrow('busy');
    await models.removeSource(TENANT, id);
    expect(existsSync(signIn)).toBe(false);
  });
});
