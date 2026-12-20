import type { MemoryKind } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { systemClock } from '../src/clock.js';
import type { Db } from '../src/db/database.js';
import { newId } from '../src/ids.js';
import type { Embedder } from '../src/memory/embedder.js';
import { MemoryStore } from '../src/memory/memory-store.js';
import { memoryTools } from '../src/tools/memory.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { fakeEmbedder } from './fake-embedder.js';

const TENANT = 'tenant';
const AGENT_A = newId();
const AGENT_B = newId();
const PROJECT = newId();
const OTHER_PROJECT = newId();

describe.each(DATABASE_KINDS)('memory (%s)', (kind) => {
  let db: Db;
  let fake: ReturnType<typeof fakeEmbedder>;
  let store: MemoryStore;
  const stores: MemoryStore[] = [];

  const open = (embedder: Embedder, waitMs?: number) => {
    const opened = new MemoryStore(db, systemClock, embedder, waitMs);
    stores.push(opened);
    return opened;
  };

  const remember = (
    content: string,
    options: {
      agentId?: string | null;
      subject?: string;
      kind?: MemoryKind;
      tenantId?: string;
      projectId?: string;
    } = {},
    target = store,
  ) =>
    target.remember({
      tenantId: options.tenantId ?? TENANT,
      agentId: options.agentId === undefined ? AGENT_A : options.agentId,
      projectId: options.projectId ?? PROJECT,
      kind: options.kind ?? 'fact',
      subject: options.subject ?? null,
      content,
      source: { userEdited: true },
    });

  const contents = (memories: { content: string }[]) => memories.map((memory) => memory.content);

  beforeEach(async () => {
    db = await freshDatabase(kind);
    fake = fakeEmbedder();
    store = open(fake.embedder);
  });

  afterEach(async () => {
    await Promise.all(stores.splice(0).map((opened) => opened.close()));
    await db.close();
  });

  it('remembers, edits and forgets', async () => {
    const memory = await remember('Prefers morning meetings', {
      subject: 'Sarah',
      kind: 'preference',
    });
    expect(await remember('Prefers morning meetings', { kind: 'preference' })).toEqual(memory);
    expect(await store.get(TENANT, memory.id)).toEqual(memory);

    const updated = await store.update(
      TENANT,
      memory.id,
      { content: 'Has a puppy', agentId: null },
      PROJECT,
    );
    expect(updated).toMatchObject({ content: 'Has a puppy', agentId: null, subject: 'Sarah' });
    expect(updated?.source.userEdited).toBe(true);
    expect(contents(await store.search({ tenantId: TENANT, agentId: AGENT_B }, 'pet', 10))).toEqual(
      ['Has a puppy'],
    );
    expect(await store.search({ tenantId: TENANT, agentId: AGENT_B }, 'early calls', 10)).toEqual(
      [],
    );

    expect(await store.delete(TENANT, memory.id)).toBe(true);
    expect(await store.delete(TENANT, memory.id)).toBe(false);
    expect(await store.list({ tenantId: TENANT }, 10)).toEqual([]);
    const vectors = await db.kysely.selectFrom('memory_vectors').select('memory_id').execute();
    expect(vectors).toEqual([]);
  });

  it('keeps private memories to their agent and shared ones for all', async () => {
    await remember('Agent A private note about Sarah', { agentId: AGENT_A });
    await remember('Agent B private note about Sarah', { agentId: AGENT_B });
    await remember('Shared note about Sarah', { agentId: null });
    await remember('Another tenant note about Sarah', { tenantId: 'other' });

    expect(contents(await store.list({ tenantId: TENANT, agentId: AGENT_A }, 10)).sort()).toEqual([
      'Agent A private note about Sarah',
      'Shared note about Sarah',
    ]);
    expect(
      contents(await store.search({ tenantId: TENANT, agentId: AGENT_B }, 'sarah note', 10)).sort(),
    ).toEqual(['Agent B private note about Sarah', 'Shared note about Sarah']);
    expect(await store.list({ tenantId: TENANT }, 10)).toHaveLength(3);
    expect(
      await store.update(
        'other',
        (await store.list({ tenantId: TENANT, agentId: AGENT_A }, 1))[0]?.id ?? '',
        {
          content: 'hijacked',
        },
        PROJECT,
      ),
    ).toBeUndefined();
  });

  it('finds memories by meaning and ranks those found both ways first', async () => {
    await remember('Prefers morning meetings', { subject: 'Sarah' });
    await remember('Sarah Chen runs sales');
    await remember('Orders a latte every afternoon');
    await remember('Drinks espresso all day', { subject: 'Sarah' });

    // No word in common: only the meaning matches.
    expect(
      contents(await store.search({ tenantId: TENANT, agentId: AGENT_A }, 'early calls', 10)),
    ).toEqual(['Prefers morning meetings']);
    const hybrid = await store.search({ tenantId: TENANT, agentId: AGENT_A }, 'Sarah coffee', 10);
    expect(hybrid[0]?.content).toBe('Drinks espresso all day');
    expect(contents(hybrid).sort()).toEqual([
      'Drinks espresso all day',
      'Orders a latte every afternoon',
      'Prefers morning meetings',
      'Sarah Chen runs sales',
    ]);
  });

  it('searches by keyword while the embedder is offline, then fills in vectors', async () => {
    fake.state.available = false;
    await remember('Prefers morning meetings', { subject: 'Sarah' });
    expect(
      contents(await store.search({ tenantId: TENANT, agentId: AGENT_A }, 'sarah', 10)),
    ).toEqual(['Prefers morning meetings']);
    expect(await store.search({ tenantId: TENANT, agentId: AGENT_A }, 'early calls', 10)).toEqual(
      [],
    );

    fake.state.available = true;
    await expect
      .poll(async () =>
        contents(await store.search({ tenantId: TENANT, agentId: AGENT_A }, 'early calls', 10)),
      )
      .toEqual(['Prefers morning meetings']);
  });

  it('answers with keywords when the embedder is slow to load', async () => {
    const slow = open({ model: 'slow', embed: () => new Promise(() => {}) }, 20);
    await remember('Prefers morning meetings', { subject: 'Sarah' }, slow);
    expect(
      contents(await slow.search({ tenantId: TENANT, agentId: AGENT_A }, 'sarah', 10)),
    ).toEqual(['Prefers morning meetings']);
  });

  it('rebuilds vectors made by another model', async () => {
    await remember('Prefers morning meetings');
    const next = fakeEmbedder('fake-v2');
    const upgraded = open(next.embedder);
    await upgraded.backfill();
    const models = await db.kysely.selectFrom('memory_vectors').select('model').execute();
    expect(models).toEqual([{ model: 'fake-v2' }]);
    expect(
      contents(await upgraded.search({ tenantId: TENANT, agentId: AGENT_A }, 'early calls', 10)),
    ).toEqual(['Prefers morning meetings']);
  });

  it('keeps facts in their project and what the user likes in every project', async () => {
    await remember('Launch is on Friday');
    await remember('Budget is tight', { projectId: OTHER_PROJECT });
    const liked = await remember('Likes short answers', { kind: 'preference' });
    expect(liked.projectId).toBeNull();

    const here = { tenantId: TENANT, agentId: AGENT_A, projectId: PROJECT, aboutYou: true };
    expect(contents(await store.list(here, 10)).sort()).toEqual([
      'Launch is on Friday',
      'Likes short answers',
    ]);
    expect(contents(await store.search(here, 'budget friday short', 10)).sort()).toEqual([
      'Launch is on Friday',
      'Likes short answers',
    ]);
    expect(contents(await store.list({ tenantId: TENANT, projectId: OTHER_PROJECT }, 10))).toEqual([
      'Budget is tight',
    ]);

    await store.clearProject(TENANT, PROJECT);
    expect(contents(await store.list({ tenantId: TENANT }, 10)).sort()).toEqual([
      'Budget is tight',
      'Likes short answers',
    ]);
  });

  it('gives agents remember and recall tools over their own memory', async () => {
    const [rememberTool, recallTool] = memoryTools(store);
    if (!rememberTool || !recallTool) throw new Error('memory tools missing');
    const context = {
      tenantId: TENANT,
      agentId: AGENT_A,
      taskId: newId(),
      projectId: PROJECT,
      sessionId: null,
      callId: 'call-1',
      signal: new AbortController().signal,
    };
    await rememberTool.run(
      { content: 'Walks her dog daily', kind: 'preference', subject: 'Sarah' },
      context,
    );
    const [saved] = await store.list({ tenantId: TENANT }, 10);
    expect(saved).toMatchObject({ agentId: AGENT_A, source: { taskId: context.taskId } });
    expect(await recallTool.run({ query: 'pet' }, context)).toEqual({
      memories: [expect.objectContaining({ subject: 'Sarah', content: 'Walks her dog daily' })],
    });
    expect(await recallTool.run({ query: 'pet' }, { ...context, agentId: AGENT_B })).toEqual({
      memories: [],
    });
    expect(
      await recallTool.run({ query: 'pet' }, { ...context, projectId: OTHER_PROJECT }),
    ).toEqual({
      memories: [expect.objectContaining({ content: 'Walks her dog daily' })],
    });
    await expect(recallTool.run({ query: 'pet' }, { ...context, agentId: null })).rejects.toThrow(
      'Only an agent has a memory',
    );
  });
});
