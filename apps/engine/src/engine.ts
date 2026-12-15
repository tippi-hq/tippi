import { type Clock, systemClock } from './clock.js';
import type { EngineConfig } from './config.js';
import { type Db, openDatabase } from './db/database.js';
import { EngineEvents } from './events.js';
import { type Install, loadInstall } from './install.js';
import { log } from './log.js';
import { type Job, LANES } from './queue/job.js';
import { Queue } from './queue/queue.js';
import { Scheduler } from './queue/scheduler.js';
import { createWake, type Wake } from './queue/wake.js';
import { type JobContext, LaneWorker } from './queue/worker.js';
import { type StageHandlers, TaskRunner } from './tasks/runner.js';
import { TaskStore } from './tasks/task-store.js';

/** Handles jobs that are not task steps, such as schedule runs, by `payload.type`. */
export type SystemJobHandler = (job: Job, context: JobContext) => Promise<void>;

interface EngineParts {
  config: EngineConfig;
  install: Install;
  db: Db;
  wake: Wake;
  queue: Queue;
  tasks: TaskStore;
  runner: TaskRunner;
  scheduler: Scheduler;
  events: EngineEvents;
  clock: Clock;
  handlers: Map<string, StageHandlers>;
}

/** The composition root: wires the plain-TypeScript core. Nest only exposes it over HTTP. */
export class Engine {
  readonly config: EngineConfig;
  readonly install: Install;
  readonly db: Db;
  readonly queue: Queue;
  readonly tasks: TaskStore;
  readonly runner: TaskRunner;
  readonly scheduler: Scheduler;
  readonly events: EngineEvents;
  readonly clock: Clock;
  /** Stage handlers by task kind; features register theirs at startup. */
  readonly handlers: Map<string, StageHandlers>;
  readonly systemJobs = new Map<string, SystemJobHandler>();
  readonly #wake: Wake;
  readonly #workers: LaneWorker[] = [];

  private constructor(parts: EngineParts) {
    this.config = parts.config;
    this.install = parts.install;
    this.db = parts.db;
    this.#wake = parts.wake;
    this.queue = parts.queue;
    this.tasks = parts.tasks;
    this.runner = parts.runner;
    this.scheduler = parts.scheduler;
    this.events = parts.events;
    this.clock = parts.clock;
    this.handlers = parts.handlers;
  }

  static async open(config: EngineConfig, clock: Clock = systemClock): Promise<Engine> {
    const install = await loadInstall(config.home);
    const db = await openDatabase(config.database);
    const wake = await createWake(db);
    const queue = new Queue(db, clock, wake);
    const tasks = new TaskStore(db, queue, clock);
    const events = new EngineEvents();
    const handlers = new Map<string, StageHandlers>();
    const runner = new TaskRunner({
      db,
      clock,
      tasks,
      events,
      handlers: (kind) => handlers.get(kind),
    });
    const scheduler = new Scheduler(db, queue, clock);
    return new Engine({
      config,
      install,
      db,
      wake,
      queue,
      tasks,
      runner,
      scheduler,
      events,
      clock,
      handlers,
    });
  }

  get tenantId(): string {
    return this.install.tenantId;
  }

  /** Start background work. Locally, leases left by a crashed process are released first. */
  async start(): Promise<void> {
    if (this.db.kind === 'sqlite') await this.queue.releaseAllLeases();
    for (const lane of LANES) {
      const worker = new LaneWorker(
        lane,
        this.db,
        this.queue,
        this.clock,
        (job, context) => this.#route(job, context),
        { onDead: this.runner.onDead },
      );
      worker.start();
      this.#workers.push(worker);
    }
    this.scheduler.start();
  }

  async stop(): Promise<void> {
    await this.scheduler.stop();
    await Promise.all(this.#workers.map((worker) => worker.stop()));
    await this.#wake.close();
    await this.db.close();
  }

  #route(job: Job, context: JobContext): Promise<void> {
    if (job.taskId) return this.runner.handle(job, context);
    const type = job.payload.type;
    const handler = typeof type === 'string' ? this.systemJobs.get(type) : undefined;
    if (!handler) {
      log.warn('job.no_handler', { jobId: job.id, kind: job.kind });
      throw new Error(`No handler for job ${job.id}`);
    }
    return handler(job, context);
  }
}
