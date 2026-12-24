import { type Clock, systemClock } from '../src/clock.js';
import type { Db } from '../src/db/database.js';
import { EngineEvents } from '../src/events.js';
import { Queue } from '../src/queue/queue.js';
import { createWake, type Wake } from '../src/queue/wake.js';
import { type JobHandler, LaneWorker } from '../src/queue/worker.js';
import { type HandlerRegistry, TaskRunner, type TaskRunnerDeps } from '../src/tasks/runner.js';
import { StepGate } from '../src/tasks/step-gate.js';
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

export interface HarnessOptions {
  clock?: Clock;
  /** Handles jobs without a task (scheduled-job firings), on a system-lane worker. */
  system?: JobHandler;
  /** Runs as a task ends or stops, in its transaction. */
  stopped?: TaskRunnerDeps['stopped'];
}

/** A real engine core on a real database: queue, task store, runner and an llm-lane worker. */
export async function createHarness(
  db: Db,
  handlers: HandlerRegistry,
  waitChecks: TaskRunnerDeps['waitChecks'] = {},
  options: HarnessOptions = {},
): Promise<Harness> {
  const clock = options.clock ?? systemClock;
  const wake = await createWake(db);
  const queue = new Queue(db, clock, wake);
  const tasks = new TaskStore(db, queue, clock);
  const events = new EngineEvents();
  const runner = new TaskRunner({
    db,
    clock,
    tasks,
    events,
    handlers,
    waitChecks,
    stopped: options.stopped,
    gate: new StepGate(),
  });
  const workers = [
    new LaneWorker('llm', db, queue, clock, runner.handle, { onDead: runner.onDead }),
  ];
  const { system } = options;
  if (system) {
    workers.push(
      new LaneWorker('system', db, queue, clock, (job, context) =>
        job.taskId ? runner.handle(job, context) : system(job, context),
      ),
    );
  }
  return {
    db,
    wake,
    queue,
    tasks,
    runner,
    events,
    start: () => {
      for (const worker of workers) worker.start();
    },
    stop: async () => {
      await Promise.all(workers.map((worker) => worker.stop()));
      await wake.close();
      await db.close();
    },
  };
}
