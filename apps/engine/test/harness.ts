import { systemClock } from '../src/clock.js';
import type { Db } from '../src/db/database.js';
import { EngineEvents } from '../src/events.js';
import { Queue } from '../src/queue/queue.js';
import { createWake, type Wake } from '../src/queue/wake.js';
import { LaneWorker } from '../src/queue/worker.js';
import { type HandlerRegistry, TaskRunner, type WaitCheck } from '../src/tasks/runner.js';
import { TaskStore } from '../src/tasks/task-store.js';

export interface Harness {
  db: Db;
  wake: Wake;
  queue: Queue;
  tasks: TaskStore;
  runner: TaskRunner;
  events: EngineEvents;
  start(): void;
  stop(): Promise<void>;
}

/** A real engine core on a real database: queue, task store, runner and an llm-lane worker. */
export async function createHarness(
  db: Db,
  handlers: HandlerRegistry,
  waitChecks: Partial<Record<'approval' | 'user', WaitCheck>> = {},
): Promise<Harness> {
  const wake = await createWake(db);
  const queue = new Queue(db, systemClock, wake);
  const tasks = new TaskStore(db, queue, systemClock);
  const events = new EngineEvents();
  const runner = new TaskRunner({ db, clock: systemClock, tasks, events, handlers, waitChecks });
  const worker = new LaneWorker('llm', db, queue, systemClock, runner.handle, {
    onDead: runner.onDead,
  });
  return {
    db,
    wake,
    queue,
    tasks,
    runner,
    events,
    start: () => worker.start(),
    stop: async () => {
      await worker.stop();
      await wake.close();
      await db.close();
    },
  };
}
