/**
 * A real engine process for the crash tests. It runs one task and SIGKILLs itself at the
 * point named by CRASH_AT, the first time only (a marker file records that it crashed).
 * Usage: engine-process <dir> <crash point> <verify: yes|no>
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { openDatabase } from '../../src/db/database.js';
import { transaction } from '../../src/db/transaction.js';
import type { StageHandlers } from '../../src/tasks/runner.js';
import { createHarness } from '../harness.js';

const [dir = '', crashAt = '', verify = 'yes'] = process.argv.slice(2);
const stepsLog = join(dir, 'steps.log');
const outside = join(dir, 'outside-world.log');
const marker = join(dir, 'crashed');

const crash = (point: string) => {
  if (point === crashAt && !existsSync(marker)) {
    writeFileSync(marker, point);
    process.kill(process.pid, 'SIGKILL');
  }
};
const happened = (key: string) =>
  existsSync(outside) && readFileSync(outside, 'utf8').split('\n').includes(key);

const advance = async () => ({ kind: 'advance' as const, note: 'ok' });
const handlers: StageHandlers = {
  frame: advance,
  check: advance,
  work: async (context) => {
    await context.step('a', z.literal('a'), async () => {
      appendFileSync(stepsLog, 'a\n');
      return 'a' as const;
    });
    await context.step('b', z.literal('b'), async () => {
      appendFileSync(stepsLog, 'b\n');
      return 'b' as const;
    });
    crash('after-steps');
    return { kind: 'advance', note: 'worked' };
  },
  release: async (context) => {
    await context.effect({
      key: 'publish',
      kind: 'post.publish',
      intent: { post: 'p1' },
      schema: z.object({ ok: z.literal(true) }),
      perform: async (key) => {
        appendFileSync(outside, `${key}\n`);
        crash('mid-effect');
        return { ok: true as const };
      },
      ...(verify === 'yes'
        ? { verify: async (key: string) => (happened(key) ? { ok: true as const } : undefined) }
        : {}),
    });
    return { kind: 'done', result: 'published', note: 'published' };
  },
};

const db = await openDatabase({ kind: 'sqlite', path: join(dir, 'engine.db') });
const harness = await createHarness(db, () => handlers);
// The local engine is the only process on its database: leases from before a crash are stale.
await harness.queue.releaseAllLeases();
const existing = await db.kysely.selectFrom('tasks').select('id').executeTakeFirst();
const taskId =
  existing?.id ??
  (
    await transaction(db, (tx) =>
      harness.tasks.create(tx, {
        tenantId: 'local',
        kind: 'crashy',
        goal: 'publish',
        doneWhen: 'published',
        trigger: { kind: 'user' },
        owner: 'user',
        scope: { tools: [], connectors: [] },
        budget: {},
      }),
    )
  ).id;
harness.start();
for (;;) {
  const task = await harness.tasks.get('local', taskId);
  if (task && (task.state === 'done' || task.state === 'waiting' || task.state === 'failed')) {
    process.stdout.write(JSON.stringify({ state: task.state, waitingFor: task.waitingFor }));
    await harness.stop();
    process.exit(0);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
}
