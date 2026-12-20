import { fileURLToPath } from 'node:url';
import type { RecentChatsLine, WaitReason } from '@tippi/protocol';
import type { KyselyPlugin } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentStore } from '../src/agents/agent-store.js';
import { loadRoles } from '../src/agents/roles.js';
import { Approvals } from '../src/chat/approvals.js';
import { ChatStore } from '../src/chat/chat-store.js';
import { RECENT_CHATS, RecentChats } from '../src/chat/recent-chats.js';
import { systemClock } from '../src/clock.js';
import { type Tx, transaction } from '../src/db/transaction.js';
import { newId } from '../src/ids.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';
import { testProjects } from './projects-harness.js';
import { defaultModels } from './test-models.js';

const ROLES_DIR = fileURLToPath(new URL('../../../roles', import.meta.url));
const TENANT = 'tenant';

describe.each(DATABASE_KINDS)('recent chats (%s)', (kind) => {
  let harness: Harness;
  let chat: ChatStore;
  let approvals: Approvals;
  let recent: RecentChats;
  let agent: { id: string; projectId: string };

  beforeEach(async () => {
    // No worker runs: tasks stay as each test leaves them.
    harness = await createHarness(await freshDatabase(kind), () => undefined);
    chat = new ChatStore(harness.db, systemClock, harness.events);
    approvals = new Approvals(harness.db, systemClock, harness.events, harness.tasks);
    recent = new RecentChats({ db: harness.db, events: harness.events, approvals });
    const projects = testProjects(harness.db, { clock: systemClock, events: harness.events });
    const agents = new AgentStore(
      harness.db,
      systemClock,
      chat,
      projects,
      () => loadRoles(ROLES_DIR),
      defaultModels,
    );
    const hired = await agents.hire(TENANT, { roleId: 'content-writer', name: 'Ada' });
    agent = { id: hired.agent.id, projectId: hired.session.projectId };
    // Only the chats each test makes are listed.
    await harness.db.kysely.deleteFrom('sessions').execute();
  });

  afterEach(async () => {
    await harness.stop();
  });

  /** A chat last active at `updatedAt`, read up to `seenAt`. */
  async function chatAt(title: string, updatedAt: number, seenAt = updatedAt): Promise<string> {
    const session = await transaction(harness.db, (tx) =>
      chat.createSession(tx, {
        tenantId: TENANT,
        projectId: agent.projectId,
        agentId: agent.id,
        title,
      }),
    );
    await harness.db.kysely
      .updateTable('sessions')
      .set({ updated_at: updatedAt, seen_at: seenAt })
      .where('id', '=', session.id)
      .execute();
    return session.id;
  }

  /** Unfinished work in the chat, writing `replyId`: working, or waiting for the reason given. */
  async function work(
    sessionId: string,
    waiting?: (tx: Tx, taskId: string) => Promise<WaitReason>,
    replyId = newId(),
  ) {
    return transaction(harness.db, async (tx) => {
      const task = await harness.tasks.create(tx, {
        tenantId: TENANT,
        kind: 'chat',
        input: { replyId },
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
      await reply(tx, sessionId, task.id, replyId);
      if (waiting) {
        await harness.tasks.update(tx, task, {
          state: 'waiting',
          waitingFor: await waiting(tx, task.id),
        });
      }
      return task;
    });
  }

  /** A streaming message of the task's reply, leaving the chat as active and as read as it was. */
  async function reply(tx: Tx, sessionId: string, taskId: string, id: string): Promise<void> {
    const before = await tx.db
      .selectFrom('sessions')
      .select(['updated_at', 'seen_at'])
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow();
    await chat.insertMessage(tx, {
      id,
      tenantId: TENANT,
      sessionId,
      author: 'agent',
      agentId: agent.id,
      taskId,
      replyTo: null,
      content: '',
      attachments: [],
      status: 'streaming',
      quiet: true,
    });
    await tx.db.updateTable('sessions').set(before).where('id', '=', sessionId).execute();
  }

  const step = (sessionId: string, messageId: string, label: string) =>
    harness.events.emit({
      tenantId: TENANT,
      event: {
        type: 'message.step',
        seq: 1,
        messageId,
        sessionId,
        step: {
          type: 'tool',
          at: 0,
          kind: 'other',
          id: label,
          tool: 'web',
          label,
          state: 'running',
        },
      },
    });

  const approval = (sessionId: string) => async (tx: Tx, taskId: string) => {
    const added = await approvals.add(tx, {
      tenantId: TENANT,
      sessionId,
      taskId,
      agentId: agent.id,
      actionKey: `key-${taskId}`,
      action: {
        tool: 'email',
        actionType: 'email.send',
        label: 'Send an email to sam@example.com',
        input: {},
        covers: [],
        refusedBy: [],
        once: false,
        always: 'chat',
      },
    });
    return { kind: 'approval' as const, approvalId: added.id };
  };

  it('lists chats waiting on the user, then working, then unread, then the rest', async () => {
    const idle = await chatAt('Weekly report', 500);
    const unread = await chatAt('Draft blog post', 100, 50);
    const working = await chatAt('Fix login bug', 10);
    const approving = await chatAt('Q3 invoices', 20);
    const asking = await chatAt('Pick a venue', 30);
    await work(working);
    await work(approving, approval(approving));
    await work(asking, async () => ({ kind: 'user', question: 'Which of the two venues?' }));

    expect(await recent.list(TENANT)).toEqual([
      {
        sessionId: asking,
        title: 'Pick a venue',
        agentName: 'Ada',
        status: 'waiting',
        step: 'Which of the two venues?',
        updatedAt: 30,
      },
      {
        sessionId: approving,
        title: 'Q3 invoices',
        agentName: 'Ada',
        status: 'waiting',
        step: 'Send an email to sam@example.com',
        updatedAt: 20,
      },
      {
        sessionId: working,
        title: 'Fix login bug',
        agentName: 'Ada',
        status: 'running',
        step: null,
        updatedAt: 10,
      },
      {
        sessionId: unread,
        title: 'Draft blog post',
        agentName: 'Ada',
        status: 'unread',
        step: null,
        updatedAt: 100,
      },
      {
        sessionId: idle,
        title: 'Weekly report',
        agentName: 'Ada',
        status: 'idle',
        step: null,
        updatedAt: 500,
      },
    ]);
  });

  it('lists a chat as waiting while its CLI agent holds a call, and its step once decided', async () => {
    const held = await chatAt('Q3 invoices', 20);
    const replyId = newId();
    const task = await work(held, undefined, replyId);
    const reason = await transaction(harness.db, async (tx) => {
      await harness.tasks.update(tx, task, { state: 'running' });
      return approval(held)(tx, task.id);
    });
    const lines: RecentChatsLine[] = [];
    const stop = recent.start(TENANT, (line) => lines.push(line));
    const listed = () => lines.at(-1)?.chats[0];
    step(held, replyId, 'Sending the invoices');
    await expect.poll(() => listed()?.step).toBe('Sending the invoices');

    await harness.runner.showHeld(TENANT, task.id, () => reason.approvalId);
    await expect.poll(listed).toMatchObject({
      sessionId: held,
      status: 'waiting',
      step: 'Send an email to sam@example.com',
    });

    // Approved, the held call carries on: its step shows again.
    await harness.runner.showHeld(TENANT, task.id, () => undefined);
    await expect.poll(listed).toMatchObject({
      sessionId: held,
      status: 'running',
      step: 'Sending the invoices',
    });
    stop();
  });

  it(`keeps busy chats however old, and lists at most ${RECENT_CHATS}`, async () => {
    const old = await chatAt('Long job', 1);
    await work(old);
    for (let index = 0; index < RECENT_CHATS + 2; index++)
      await chatAt(`Chat ${index}`, 100 + index);

    const listed = await recent.list(TENANT);
    expect(listed).toHaveLength(RECENT_CHATS);
    expect(listed[0]).toMatchObject({ sessionId: old, status: 'running' });
    expect(listed[1]?.title).toBe(`Chat ${RECENT_CHATS + 1}`);
  });

  it('does not count a paused task as working', async () => {
    const paused = await chatAt('On hold', 10);
    await work(paused);
    await harness.db.kysely.updateTable('tasks').set({ paused_at: 20 }).execute();
    expect(await recent.list(TENANT)).toEqual([expect.objectContaining({ status: 'idle' })]);
  });

  it('leaves out archived chats, busy or not', async () => {
    const kept = await chatAt('Weekly report', 10);
    const archived = await chatAt('Old invoices', 20, 10);
    await work(archived);
    await chat.updateSession(TENANT, archived, { archived: true });
    expect(await recent.list(TENANT)).toEqual([expect.objectContaining({ sessionId: kept })]);
  });

  it('sends the list again on request, as after an agent is renamed', async () => {
    await chatAt('Weekly report', 10);
    const lines: RecentChatsLine[] = [];
    const stop = recent.start(TENANT, (line) => lines.push(line));
    await expect.poll(() => lines.length).toBe(1);
    await harness.db.kysely.updateTable('agents').set({ name: 'Bea' }).execute();
    recent.refresh();
    await expect.poll(() => lines.at(-1)?.chats[0]?.agentName).toBe('Bea');
    stop();
  });

  it('keeps each reply’s steps until its own task ends', async () => {
    const id = await chatAt('Two replies', 10);
    await work(id, undefined, 'R1');
    const second = await work(id, undefined, 'R2');
    const lines: RecentChatsLine[] = [];
    const stop = recent.start(TENANT, (line) => lines.push(line));
    const stepOf = () => lines.at(-1)?.chats[0]?.step;
    for (const [replyId, label] of [
      ['R1', 'Searching the web'],
      ['R2', 'Reading 4 files'],
    ] as const) {
      harness.events.emit({
        tenantId: TENANT,
        event: {
          type: 'message.step',
          seq: 1,
          messageId: replyId,
          sessionId: id,
          step: {
            type: 'tool',
            at: 0,
            kind: 'other',
            id: 'c1',
            tool: 'web',
            label,
            state: 'running',
          },
        },
      });
    }
    await expect.poll(stepOf).toBe('Reading 4 files');

    // The second reply is stopped mid-call: its step goes, the first reply's stays.
    await harness.runner.kill(TENANT, second.id);
    await expect.poll(stepOf).toBe('Searching the web');

    // A call the stopped reply reports late is over too.
    harness.events.emit({
      tenantId: TENANT,
      event: {
        type: 'message.step',
        seq: 1,
        messageId: 'R2',
        sessionId: id,
        step: {
          type: 'tool',
          at: 0,
          kind: 'other',
          id: 'c2',
          tool: 'web',
          label: 'Late',
          state: 'running',
        },
      },
    });
    expect(await recent.list(TENANT)).toEqual([
      expect.objectContaining({ sessionId: id, step: 'Searching the web' }),
    ]);
    stop();
  });

  it('shows the step of a reply carried on after an approval, and none while it waits', async () => {
    const id = await chatAt('Q3 invoices', 10);
    const task = await work(id, undefined, 'R1');
    const lines: RecentChatsLine[] = [];
    const stop = recent.start(TENANT, (line) => lines.push(line));
    const stepOf = () => lines.at(-1)?.chats[0]?.step;
    step(id, 'R1', 'Reading invoices');
    await expect.poll(stepOf).toBe('Reading invoices');

    // Waiting on an approval: its action is the step, and the call it paused in is over.
    await transaction(harness.db, async (tx) => {
      const current = await harness.tasks.get(TENANT, task.id, tx);
      if (!current) throw new Error('task vanished');
      await harness.tasks.update(tx, current, {
        state: 'waiting',
        waitingFor: await approval(id)(tx, task.id),
      });
    });
    await expect.poll(stepOf).toBe('Send an email to sam@example.com');

    // Approved: the reply carries on in a message of its own.
    await transaction(harness.db, async (tx) => {
      const current = await harness.tasks.get(TENANT, task.id, tx);
      if (!current) throw new Error('task vanished');
      await harness.tasks.update(tx, current, { state: 'running', waitingFor: null });
      await reply(tx, id, task.id, 'R1-after');
    });
    await expect.poll(stepOf).toBeNull();
    step(id, 'R1-after', 'Sending the email');
    await expect.poll(stepOf).toBe('Sending the email');
    stop();
  });

  it('keeps a step that starts while the list is being read', async () => {
    const id = await chatAt('Fix login bug', 10);
    const task = await work(id, undefined, 'R1');
    // The first read of tasks misses the new one, as one created just after it would be, and the
    // reply's first call starts right then.
    let first = true;
    const racing: KyselyPlugin = {
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (!first) return result;
        first = false;
        harness.events.emit({
          tenantId: TENANT,
          event: {
            type: 'message.step',
            seq: 1,
            messageId: 'R1',
            sessionId: id,
            step: {
              type: 'tool',
              at: 0,
              kind: 'other',
              id: 'c1',
              tool: 'web',
              label: 'Searching the web',
              state: 'running',
            },
          },
        });
        const rows = result.rows.filter((row) => row.id !== task.id);
        return { ...result, rows };
      },
    };
    const db = { ...harness.db, kysely: harness.db.kysely.withPlugin(racing) };
    const racy = new RecentChats({ db, events: harness.events, approvals });
    const lines: RecentChatsLine[] = [];
    const stop = racy.start(TENANT, (line) => lines.push(line));
    await expect.poll(() => lines.at(-1)?.chats[0]?.step).toBe('Searching the web');
    stop();
  });

  it('sends the list at start and again when a step starts or ends, but not when unchanged', async () => {
    const working = await chatAt('Fix login bug', 10);
    await work(working, undefined, 'R1');
    const lines: RecentChatsLine[] = [];
    const stop = recent.start(TENANT, (line) => lines.push(line));
    const stepOf = () => lines.at(-1)?.chats[0]?.step;
    await expect.poll(() => lines.length).toBe(1);
    expect(stepOf()).toBeNull();

    const activity = (label: string, state: 'running' | 'done') =>
      harness.events.emit({
        tenantId: TENANT,
        event: {
          type: 'message.step',
          seq: 1,
          messageId: 'R1',
          sessionId: working,
          step: { type: 'tool', at: 0, kind: 'other', id: label, tool: 'web', label, state },
        },
      });
    activity('Searching the web', 'running');
    await expect.poll(stepOf).toBe('Searching the web');
    activity('Searching the web', 'done');
    await expect.poll(stepOf).toBeNull();

    // Nothing changed: no line. The next change shows that none was sent in between.
    const session = await chat.getSession(TENANT, working);
    if (!session) throw new Error('chat vanished');
    harness.events.emit({ tenantId: TENANT, event: { type: 'session', session } });
    activity('Reading 4 files', 'running');
    await expect.poll(stepOf).toBe('Reading 4 files');
    expect(lines.map((line) => line.chats[0]?.step)).toEqual([
      null,
      'Searching the web',
      null,
      'Reading 4 files',
    ]);
    stop();
  });
});
