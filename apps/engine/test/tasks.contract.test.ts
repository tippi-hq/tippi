import type { Stage } from '@tippi/protocol';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { transaction } from '../src/db/transaction.js';
import { readJournal } from '../src/tasks/journal.js';
import type { StageHandlers } from '../src/tasks/runner.js';
import { EscalationError, type StageContext } from '../src/tasks/stage-context.js';
import type { StageOutcome } from '../src/tasks/stage-machine.js';
import type { NewTask, StoredTask } from '../src/tasks/task-store.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';
import { createHarness, type Harness } from './harness.js';

const advance = async (): Promise<StageOutcome> => ({ kind: 'advance', note: 'ok' });
const finish = async (): Promise<StageOutcome> => ({ kind: 'done', result: 'ok', note: 'done' });
const simple: StageHandlers = { frame: advance, work: advance, check: advance, release: finish };

const base: Omit<NewTask, 'kind'> = {
  tenantId: 'tenant',
  goal: 'test goal',
  doneWhen: 'it ran',
  trigger: { kind: 'user' },
  owner: 'user',
  scope: { tools: ['search', 'email.send'], connectors: ['gmail'] },
  budget: {},
};

describe.each(DATABASE_KINDS)('task loop contract (%s)', (kind) => {
  let harness: Harness;
  const handlers = new Map<string, StageHandlers>([['simple', simple]]);
  /** The tasks reported as ended or stopped, in order. */
  let stopped: string[];

  beforeEach(async () => {
    handlers.clear();
    handlers.set('simple', simple);
    stopped = [];
    harness = await createHarness(
      await freshDatabase(kind),
      (taskKind) => handlers.get(taskKind),
      {},
      { stopped: async (_tx, task) => stopped.push(`${task.kind} ${task.state}`) },
    );
    harness.start();
  });

  afterEach(async () => {
    await harness.stop();
  });

  const create = (task: Partial<NewTask> & { kind: string }) =>
    transaction(harness.db, (tx) => harness.tasks.create(tx, { ...base, ...task }));

  const settled = async (id: string, states: StoredTask['state'][] = ['done', 'failed']) => {
    let task: StoredTask | undefined;
    await expect
      .poll(
        async () => {
          task = await harness.tasks.get('tenant', id);
          return task?.state;
        },
        { timeout: 5000 },
      )
      .toSatisfy((state) => states.includes(state as StoredTask['state']));
    if (!task) throw new Error('task vanished');
    return task;
  };

  const stagesEntered = async (id: string): Promise<Stage[]> =>
    (await readJournal(harness.db, 'tenant', id))
      .filter((entry) => entry.kind === 'stage.enter')
      .map((entry) => entry.stage);

  it('knows a chat is working until its last task ends', async () => {
    handlers.set('asks', {
      ...simple,
      work: async () => ({ kind: 'wait', reason: { kind: 'user', question: 'Which?' }, note: '' }),
    });
    const done = await create({ kind: 'simple', sessionId: 'chat' });
    await settled(done.id);
    expect(await harness.tasks.isWorking('tenant', 'chat')).toBe(false);
    const waiting = await create({ kind: 'asks', sessionId: 'chat' });
    await settled(waiting.id, ['waiting']);
    expect(await harness.tasks.isWorking('tenant', 'chat')).toBe(true);
    expect(await harness.tasks.isWorking('other', 'chat')).toBe(false);
    // A task without a chat is asked about by its own ID.
    const job = await create({ kind: 'asks' });
    await settled(job.id, ['waiting']);
    expect(await harness.tasks.isWorking('tenant', job.id)).toBe(true);
    expect(await harness.tasks.isWorking('tenant', done.id)).toBe(false);
  });

  it('runs Frame → Work → Check → Release and records each stage', async () => {
    const task = await create({ kind: 'simple' });
    const done = await settled(task.id);
    expect(done.state).toBe('done');
    expect(done.result).toBe('ok');
    expect(await stagesEntered(task.id)).toEqual(['frame', 'work', 'check', 'release']);
  });

  it('jumps back with a reason, and escalates after 3 jumps to the same stage', async () => {
    let checks = 0;
    handlers.set('picky', {
      ...simple,
      check: async () => {
        checks++;
        return { kind: 'back', to: 'work', reason: `attempt ${checks} was off` };
      },
    });
    const task = await create({ kind: 'picky' });
    const waiting = await settled(task.id, ['waiting']);
    expect(checks).toBe(3);
    expect(waiting.waitingFor).toEqual({
      kind: 'user',
      question: 'Jumped back to work 3 times. Last reason: attempt 3 was off',
    });
    expect(await stagesEntered(task.id)).toEqual([
      'frame',
      'work',
      'check',
      'work',
      'check',
      'work',
      'check',
    ]);
  });

  it('marks a question that comes from a failure, so it can be reported as an error', async () => {
    handlers.set('broken', {
      ...simple,
      work: async () => {
        throw new EscalationError('The model provider rejected the API key.', { failure: true });
      },
    });
    const task = await create({ kind: 'broken' });
    expect((await settled(task.id, ['waiting'])).waitingFor).toEqual({
      kind: 'user',
      question: 'The model provider rejected the API key.',
      error: true,
    });
    expect(stopped).toEqual(['broken waiting']);
  });

  it('never lets a stage before Release finish the task', async () => {
    handlers.set('hasty', { ...simple, work: finish });
    const task = await create({ kind: 'hasty' });
    const failed = await settled(task.id);
    expect(failed.state).toBe('failed');
  });

  it('sleeps until a time, then resumes the same pass without redoing its steps', async () => {
    let calls = 0;
    // Timed from the first run, not the test's start: a busy machine may start the task late.
    let wakeAt: number | undefined;
    handlers.set('sleepy', {
      ...simple,
      work: async (context: StageContext) => {
        await context.step('expensive', z.number(), async () => ++calls);
        wakeAt ??= Date.now() + 300;
        if (Date.now() < wakeAt) {
          return { kind: 'wait', reason: { kind: 'until', at: wakeAt }, note: 'later' };
        }
        return { kind: 'advance', note: 'woke' };
      },
    });
    const task = await create({ kind: 'sleepy' });
    await settled(task.id, ['waiting']);
    const done = await settled(task.id);
    expect(done.state).toBe('done');
    expect(calls).toBe(1);
  });

  it('runs child tasks with narrowed scope and wakes the parent when they finish', async () => {
    handlers.set('parent', {
      ...simple,
      work: async (context) => {
        const childId = await context.spawnChild('research', {
          kind: 'simple',
          goal: 'child',
          doneWhen: 'done',
          scope: { tools: ['search', 'shell'], connectors: [] },
          budget: {},
        });
        const child = await harness.tasks.get('tenant', childId);
        if (child?.state !== 'done') {
          return { kind: 'wait', reason: { kind: 'child', taskId: childId }, note: 'waiting' };
        }
        return { kind: 'advance', note: 'child done' };
      },
    });
    const parent = await create({ kind: 'parent' });
    expect((await settled(parent.id)).state).toBe('done');
    const [child] = await harness.tasks.children('tenant', parent.id);
    expect(child?.scope).toEqual({ tools: ['search'], connectors: [] });
    expect(child?.rootId).toBe(parent.id);
    expect(stopped).toContain('parent waiting');
    expect(stopped).toContain('simple done');
  });

  it('performs an effect at most once across reruns of a stage', async () => {
    const sent: string[] = [];
    let runs = 0;
    handlers.set('mailer', {
      ...simple,
      release: async (context) => {
        runs++;
        await context.effect({
          key: 'send',
          kind: 'email.send',
          intent: { to: 'someone' },
          schema: z.object({ messageId: z.string() }),
          perform: async (idempotencyKey) => {
            sent.push(idempotencyKey);
            return { messageId: 'm1' };
          },
        });
        // Simulate a crash after the effect but before the stage commits.
        if (runs === 1) throw new Error('crash');
        return { kind: 'done', result: 'sent', note: 'sent' };
      },
    });
    const task = await create({ kind: 'mailer' });
    const waiting = await settled(task.id, ['waiting']);
    expect(waiting.waitingFor?.kind).toBe('user');
    await harness.runner.resume('tenant', task.id);
    expect((await settled(task.id)).state).toBe('done');
    expect(runs).toBe(2);
    expect(sent).toHaveLength(1);
  });

  it('pauses, resumes and kills tasks', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    handlers.set('slow', {
      ...simple,
      work: async () => {
        await gate;
        return { kind: 'advance', note: 'ok' };
      },
    });
    let finishPaused = () => {};
    const pausedGate = new Promise<void>((resolve) => {
      finishPaused = resolve;
    });
    let entered = () => {};
    const working = new Promise<void>((resolve) => {
      entered = resolve;
    });
    handlers.set('pausable', {
      ...simple,
      work: async () => {
        entered();
        await pausedGate;
        return { kind: 'advance', note: 'ok' };
      },
    });
    const held = await create({ kind: 'pausable' });
    await working;
    await harness.runner.pause('tenant', held.id);
    finishPaused();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await harness.tasks.get('tenant', held.id))?.state).toBe('running');
    await harness.runner.resume('tenant', held.id);
    expect((await settled(held.id)).state).toBe('done');

    const slow = await create({ kind: 'slow' });
    const child = await transaction(harness.db, async (tx) => {
      const parent = await harness.tasks.get('tenant', slow.id, tx);
      if (!parent) throw new Error('missing');
      return harness.tasks.create(tx, { ...base, kind: 'slow', parent });
    });
    await harness.runner.kill('tenant', slow.id);
    release();
    expect((await settled(slow.id, ['discarded'])).state).toBe('discarded');
    expect((await settled(child.id, ['discarded'])).state).toBe('discarded');
  });

  it('stops a stage killed while it is still being set up', async () => {
    let ranUnstopped = false;
    handlers.set('early', {
      ...simple,
      frame: async ({ signal }) => {
        await killing;
        ranUnstopped = !signal.aborted;
        return { kind: 'advance', note: 'ok' };
      },
    });
    let killing: Promise<string[]> | undefined;
    let taskId = '';
    const get = handlers.get.bind(handlers);
    // The kill lands as the runner looks up the stage to run, after it has claimed the task.
    handlers.get = (kind: string) => {
      if (kind === 'early') killing ??= harness.runner.kill('tenant', taskId);
      return get(kind);
    };
    taskId = (await create({ kind: 'early' })).id;
    await expect.poll(() => killing, { timeout: 5000 }).toBeDefined();
    await harness.runner.ended((await killing) ?? []);
    expect(ranUnstopped).toBe(false);
    expect((await settled(taskId, ['discarded'])).state).toBe('discarded');
  });

  it('tells when a killed stage has ended, as one that takes a moment to stop', async () => {
    let entered = () => {};
    const working = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let stopped = false;
    handlers.set('lingering', {
      ...simple,
      work: async ({ signal }) => {
        entered();
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        // As a command given a moment to exit once told to stop.
        await new Promise((resolve) => setTimeout(resolve, 100));
        stopped = true;
        throw signal.reason;
      },
    });
    const task = await create({ kind: 'lingering' });
    await working;
    const killed = await harness.runner.kill('tenant', task.id);
    expect(killed).toEqual([task.id]);
    expect(stopped).toBe(false);
    await harness.runner.ended(killed);
    expect(stopped).toBe(true);
  });

  it('does not lose a signal that arrives while the stage is still running', async () => {
    let approved = false;
    let work = 0;
    handlers.set('approval', {
      ...simple,
      work: async () => {
        work++;
        if (approved) return { kind: 'advance', note: 'approved' };
        approved = true; // the approval lands before the stage commits its wait
        const approvalId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
        return { kind: 'wait', reason: { kind: 'approval', approvalId }, note: 'ask' };
      },
      check: advance,
    });
    await harness.stop();
    harness = await createHarness(await freshDatabase(kind), (taskKind) => handlers.get(taskKind), {
      approval: async () => approved,
    });
    harness.start();
    const task = await transaction(harness.db, (tx) =>
      harness.tasks.create(tx, { ...base, kind: 'approval' }),
    );
    expect((await settled(task.id)).state).toBe('done');
    expect(work).toBe(2);
  });
  it('stops a running stage at once when the task is killed', async () => {
    let stageStarted = () => {};
    const started = new Promise<void>((resolve) => {
      stageStarted = resolve;
    });
    let sawAbort = false;
    handlers.set('endless', {
      ...simple,
      work: (context) =>
        new Promise((_resolve, reject) => {
          context.signal.addEventListener('abort', () => {
            sawAbort = true;
            reject(context.signal.reason);
          });
          stageStarted();
        }),
    });
    const task = await create({ kind: 'endless' });
    await started;
    await harness.runner.kill('tenant', task.id);
    expect(sawAbort).toBe(true);
    expect((await settled(task.id, ['discarded'])).state).toBe('discarded');
    const jobs = await harness.db.kysely.selectFrom('jobs').select('id').execute();
    const dead = await harness.db.kysely.selectFrom('dead_jobs').select('id').execute();
    expect([jobs.length, dead.length]).toEqual([0, 0]);
  });

  it('kills a task as its stage commits, without deadlock', async () => {
    let started = () => {};
    const stageStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let goOn = () => {};
    const killHeld = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    let returned = () => {};
    const stageReturned = new Promise<void>((resolve) => {
      returned = resolve;
    });
    handlers.set('racing', {
      ...simple,
      frame: async () => {
        started();
        await killHeld;
        returned();
        return { kind: 'advance', note: 'ok' };
      },
    });
    const task = await create({ kind: 'racing' });
    await stageStarted;
    // A kill holds the task, then removes its job, while the stage's outcome commits. Waiting on
    // the commit is how they would deadlock, so the kill gives up rather than wait.
    await transaction(harness.db, async (tx) => {
      if (tx.dialect === 'postgres') await sql`SET LOCAL lock_timeout = '500ms'`.execute(tx.db);
      await harness.tasks.lock(tx, 'tenant', task.id);
      goOn();
      await stageReturned;
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.db.deleteFrom('jobs').where('dedupe_key', '=', `task:${task.id}`).execute();
    });
    await harness.runner.kill('tenant', task.id);
    expect((await settled(task.id, ['discarded'])).state).toBe('discarded');
  });

  it('stops showing a call held for the user once its run is over', async () => {
    const approvalId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const seen: (string | undefined)[] = [];
    const record = async (context: StageContext) => {
      seen.push((await harness.tasks.get('tenant', context.task.id))?.waitingFor?.kind);
    };
    handlers.set('holding', {
      ...simple,
      frame: async (context) => {
        await record(context);
        return advance();
      },
      // A CLI agent holds a call, and its run ends without saying the call is over.
      work: async (context) => {
        await harness.runner.showHeld('tenant', context.task.id, () => approvalId);
        await record(context);
        return advance();
      },
      check: async (context) => {
        await record(context);
        return advance();
      },
    });
    // Left running and held, as by a crash mid-call.
    const task = await transaction(harness.db, async (tx) => {
      const created = await harness.tasks.create(tx, { ...base, kind: 'holding' });
      return harness.tasks.update(tx, created, {
        state: 'running',
        waitingFor: { kind: 'approval', approvalId },
      });
    });
    expect((await settled(task.id)).waitingFor).toBeNull();
    expect(seen).toEqual([undefined, 'approval', undefined]);
  });
});
