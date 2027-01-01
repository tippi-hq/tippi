import { fileURLToPath } from 'node:url';
import type { ServerEvent, TaskState } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { AutoArchive } from '../src/chat/auto-archive.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { transaction } from '../src/db/transaction.js';
import { newId } from '../src/ids.js';
import type { ProjectStore } from '../src/projects/project-store.js';
import { JobStore } from '../src/schedules/job-store.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';
import { testProjects } from './projects-harness.js';
import { defaultModels } from './test-models.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

describe.each(DATABASE_KINDS)('auto-archive (%s)', (kind) => {
  let now: number;
  let harness: Harness;
  let chat: ChatStore;
  let projects: ProjectStore;
  let jobs: JobStore;
  let autoArchive: AutoArchive;
  let agent: { id: string; projectId: string };
  let events: ServerEvent[];

  beforeEach(async () => {
    now = 100 * DAY;
    const clock = { now: () => now };
    harness = await createHarness(
      await freshDatabase(kind),
      () => undefined,
      {},
      {
        clock,
        system: (job, context) => autoArchive.run(job.tenantId, context),
      },
    );
    const { db, queue } = harness;
    chat = new ChatStore(db, clock, harness.events);
    projects = testProjects(db, { clock, events: harness.events });
    jobs = new JobStore({ db, clock, queue, events: harness.events, zone: () => 'UTC' });
    autoArchive = new AutoArchive({ db, clock, queue, chat });
    const agents = new AgentStore(
      db,
      clock,
      chat,
      projects,
      () => loadRoles(ROLES_DIR),
      defaultModels,
    );
    const hired = await agents.hire(TENANT, { roleId: 'content-writer', name: 'Ada' });
    agent = { id: hired.agent.id, projectId: hired.session.projectId };
    await db.kysely.deleteFrom('sessions').execute();
    events = [];
    harness.events.subscribe(({ event }) => events.push(event));
  });

  afterEach(async () => {
    await harness.stop();
  });

  /** A chat whose last activity was `daysAgo` days ago. */
  async function chatIdle(daysAgo: number, projectId = agent.projectId): Promise<string> {
    const session = await transaction(harness.db, (tx) =>
      chat.createSession(tx, { tenantId: TENANT, projectId, agentId: agent.id, title: 'Plan' }),
    );
    await harness.db.kysely
      .updateTable('sessions')
      .set({ updated_at: now - daysAgo * DAY })
      .where('id', '=', session.id)
      .execute();
    return session.id;
  }

  const archivedAt = async (id: string) => (await chat.getSession(TENANT, id))?.archivedAt;

  function task(sessionId: string, state: TaskState) {
    return transaction(harness.db, async (tx) => {
      const created = await harness.tasks.create(tx, {
        tenantId: TENANT,
        kind: 'chat',
        goal: 'Reply',
        doneWhen: 'Replied',
        trigger: { kind: 'user' },
        owner: 'user',
        scope: { tools: [], connectors: [] },
        budget: {},
        agentId: agent.id,
        projectId: agent.projectId,
        sessionId,
      });
      return harness.tasks.update(tx, created, { state });
    });
  }

  function job(sessionId: string, status: 'active' | 'paused' | 'finished' | 'deleted') {
    return transaction(harness.db, async (tx) => {
      const created = await jobs.create(tx, {
        tenantId: TENANT,
        projectId: agent.projectId,
        agentId: agent.id,
        sessionId,
        createdBy: null,
        sourceKey: null,
        name: 'Weekly summary',
        instruction: 'Summarise the week.',
        rule: { kind: 'cron', cron: '0 10 * * 1' },
        timeZone: null,
        ifMissed: 'run',
        scopeCap: null,
      });
      await jobs.update(tx, created, { status });
    });
  }

  it('archives chats idle past their project’s days, and counts them again from an unarchive', async () => {
    const stale = await chatIdle(31);
    const recent = await chatIdle(29);

    await autoArchive.sweep(TENANT);
    expect(await archivedAt(stale)).toBe(now);
    expect(await archivedAt(recent)).toBeNull();
    // Open apps drop it from their lists.
    expect(events).toContainEqual({
      type: 'session',
      session: expect.objectContaining({ id: stale, archivedAt: now }),
    });

    await projects.update(TENANT, agent.projectId, { autoArchiveDays: 5 });
    await autoArchive.sweep(TENANT);
    expect(await archivedAt(recent)).toBe(now);

    // Brought back, it has its days again, though nothing was said in it.
    await chat.updateSession(TENANT, stale, { archived: false });
    now += 4 * DAY;
    await autoArchive.sweep(TENANT);
    expect(await archivedAt(stale)).toBeNull();
    now += 2 * DAY;
    await autoArchive.sweep(TENANT);
    expect(await archivedAt(stale)).toBe(now);
  });

  it('never archives a pinned chat, and counts its days again once unpinned (#17)', async () => {
    const pinned = await chatIdle(300);
    await chat.updateSession(TENANT, pinned, { pinned: true });
    await autoArchive.sweep(TENANT);
    expect(await archivedAt(pinned)).toBeNull();

    await chat.updateSession(TENANT, pinned, { pinned: false });
    now += 29 * DAY;
    // Unpinning it again changes nothing, so its days go on.
    await chat.updateSession(TENANT, pinned, { pinned: false });
    await autoArchive.sweep(TENANT);
    expect(await archivedAt(pinned)).toBeNull();
    now += 2 * DAY;
    await autoArchive.sweep(TENANT);
    expect(await archivedAt(pinned)).toBe(now);
  });

  it('never archives a chat with a job that will run, work under way, or a question for the user', async () => {
    const withJob = await chatIdle(40);
    await job(withJob, 'active');
    const withPausedJob = await chatIdle(40);
    await job(withPausedJob, 'paused');
    const withFinishedJob = await chatIdle(40);
    await job(withFinishedJob, 'finished');
    const working = await chatIdle(40);
    await task(working, 'running');
    const waiting = await chatIdle(40);
    await task(waiting, 'waiting');
    const done = await chatIdle(40);
    await task(done, 'done');
    // A browser handover is an approval too.
    const asking = await chatIdle(40);
    const asked = await task(asking, 'done');
    await harness.db.kysely
      .insertInto('approvals')
      .values({
        id: newId(),
        tenant_id: TENANT,
        session_id: asking,
        task_id: asked.id,
        agent_id: agent.id,
        action_key: 'sign-in',
        action: '{}',
        status: 'pending',
        created_at: now - 30 * DAY,
        decided_at: null,
      })
      .execute();

    await autoArchive.sweep(TENANT);
    for (const kept of [withJob, withPausedJob, working, waiting, asking]) {
      expect(await archivedAt(kept)).toBeNull();
    }
    for (const archived of [withFinishedJob, done]) expect(await archivedAt(archived)).toBe(now);
  });

  it('leaves projects alone that have it switched off or are archived', async () => {
    const off = await projects.create(TENANT, { name: 'Off', autoArchive: false });
    const inOff = await chatIdle(40, off.id);
    const archived = await projects.create(TENANT, { name: 'Old' });
    const inArchived = await chatIdle(40, archived.id);
    await harness.db.kysely
      .updateTable('projects')
      .set({ archived_at: now })
      .where('id', '=', archived.id)
      .execute();

    await autoArchive.sweep(TENANT);
    expect(await archivedAt(inOff)).toBeNull();
    expect(await archivedAt(inArchived)).toBeNull();
  });

  it('goes by the setting as it is when it gets to each chat', async () => {
    const first = await chatIdle(40);
    const second = await chatIdle(40);
    const switching = new AutoArchive({
      db: harness.db,
      clock: { now: () => now },
      queue: harness.queue,
      chat: {
        archiveIn: (tx, tenantId, id) => chat.archiveIn(tx, tenantId, id),
        // The user switches it off once the sweep has read which projects have it on.
        lockSession: async (tx, tenantId, id) => {
          await tx.db.updateTable('projects').set({ auto_archive: 0 }).execute();
          return chat.lockSession(tx, tenantId, id);
        },
      },
    });

    await switching.sweep(TENANT);
    expect(await archivedAt(first)).toBeNull();
    expect(await archivedAt(second)).toBeNull();
  });

  it('sweeps once queued, then keeps one sweep queued an hour on', async () => {
    const stale = await chatIdle(31);
    await autoArchive.soon(TENANT);
    await autoArchive.soon(TENANT);
    harness.start();

    await vi.waitFor(async () => expect(await archivedAt(stale)).toBe(now));
    // Each asked-for sweep runs; one hourly sweep stays queued.
    await vi.waitFor(async () => {
      const queued = await harness.db.kysely
        .selectFrom('jobs')
        .select(['run_at', 'dedupe_key'])
        .execute();
      expect(queued.map((each) => ({ ...each, run_at: Number(each.run_at) }))).toEqual([
        { run_at: now + HOUR, dedupe_key: `auto-archive:${TENANT}` },
      ]);
    });
  });
});
