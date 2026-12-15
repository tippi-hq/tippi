import { join } from 'node:path';
import { AgentStore, HireError } from './agents/agent-store.js';
import { loadRoles, type Role } from './agents/roles.js';
import { ChatStore } from './chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from './chat/chat-task.js';
import { ToolGrants } from './cli-agents/tool-grants.js';
import { type Clock, systemClock } from './clock.js';
import type { EngineConfig } from './config.js';
import { Connectors } from './connectors/connectors.js';
import { type Db, openDatabase } from './db/database.js';
import { transaction } from './db/transaction.js';
import { EngineEvents } from './events.js';
import { InboxStore } from './inbox/inbox-store.js';
import { Attention } from './proactivity/attention.js';
import { GoalStore } from './proactivity/goals.js';
import { proactivityTools } from './proactivity/tools.js';
import {
  DISCOVER_TASK,
  discoverHandlers,
  discoverNewData,
  proactivityTick,
  startDiscovery,
  WATCH_TASK,
  type WatchDeps,
  watchHandlers,
} from './proactivity/watch.js';
import { onConflictDecided, REQUEST_TASK, requestHandlers } from './team/requests.js';
import { teamTools } from './team/tools.js';

/** System job (and schedule name) for digests and agents' regular checks. */
const PROACTIVITY_JOB = 'proactivity.tick';

import { type Install, loadInstall } from './install.js';
import { log } from './log.js';
import { type Embedder, localEmbedder } from './memory/embedder.js';
import { MemoryStore } from './memory/memory-store.js';
import { ModelStore } from './models/model-store.js';
import { PLAYBOOK_SCHEDULE_JOB, PlaybookStore } from './playbooks/playbook-store.js';
import { Playbooks } from './playbooks/playbooks.js';
import { PLAYBOOK_RUN_TASK, playbookRunHandlers } from './playbooks/run-task.js';
import { PLAYBOOK_STEP_TASK, playbookStepHandlers } from './playbooks/step-task.js';
import { type Job, LANES } from './queue/job.js';
import { Queue } from './queue/queue.js';
import { Scheduler } from './queue/scheduler.js';
import { createWake, type Wake } from './queue/wake.js';
import { type JobContext, LaneWorker } from './queue/worker.js';
import type { SandboxManager } from './sandbox/manager.js';
import { createSandbox, subscriptionsOf } from './sandbox/setup.js';
import { type Keychain, systemKeychain } from './secrets/keychain.js';
import { Vault } from './secrets/vault.js';
import { type StageHandlers, TaskRunner } from './tasks/runner.js';
import { TaskStore } from './tasks/task-store.js';
import { toolCatalog } from './tools/catalog.js';
import { codingTool } from './tools/coding.js';
import { fileTools } from './tools/files.js';
import { memoryTools } from './tools/memory.js';
import { playbookTools } from './tools/playbooks.js';
import { browserTool, shellTools } from './tools/sandbox.js';
import { webFetch } from './tools/web-fetch.js';
import { WorkspaceFiles } from './workspaces/files.js';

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
  models: ModelStore;
  agents: AgentStore;
  chat: ChatStore;
  chatService: ChatService;
  memory: MemoryStore;
  roles: () => Promise<readonly Role[]>;
  grants: ToolGrants;
  port: { value: number };
  files: WorkspaceFiles;
  inbox: InboxStore;
  goals: GoalStore;
  attention: Attention;
  watch: WatchDeps;
  sandbox: SandboxManager;
  connectors: Connectors;
  playbooks: Playbooks;
}

export interface EngineOptions {
  clock?: Clock;
  /** Tests pass an in-memory keychain; the app uses the OS keychain. */
  keychain?: Keychain;
  /** Tests pass a fake; the app runs a local model, loaded on first use. */
  embedder?: Embedder;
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
  readonly models: ModelStore;
  readonly agents: AgentStore;
  readonly chat: ChatStore;
  readonly chatService: ChatService;
  readonly memory: MemoryStore;
  readonly inbox: InboxStore;
  readonly goals: GoalStore;
  readonly attention: Attention;
  readonly #watch: WatchDeps;
  /** Role templates, read once and cached. */
  readonly roles: () => Promise<readonly Role[]>;
  /** Tools lent to CLI agents over MCP, per task. */
  readonly grants: ToolGrants;
  /** Workspace folders on this machine (WS-2). */
  readonly files: WorkspaceFiles;
  /** Workspace sandboxes (WS-3). */
  readonly sandbox: SandboxManager;
  /** Composio toolkits and MCP servers (J8). */
  readonly connectors: Connectors;
  /** Playbooks and their runs (PB-1..PB-6). Connectors report events to it. */
  readonly playbooks: Playbooks;
  readonly systemJobs = new Map<string, SystemJobHandler>();
  readonly #port: { value: number };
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
    this.models = parts.models;
    this.agents = parts.agents;
    this.chat = parts.chat;
    this.chatService = parts.chatService;
    this.memory = parts.memory;
    this.roles = parts.roles;
    this.grants = parts.grants;
    this.files = parts.files;
    this.sandbox = parts.sandbox;
    this.inbox = parts.inbox;
    this.goals = parts.goals;
    this.attention = parts.attention;
    this.#watch = parts.watch;
    this.systemJobs.set(PROACTIVITY_JOB, (job) => proactivityTick(this.#watch, job.tenantId));
    this.connectors = parts.connectors;
    this.playbooks = parts.playbooks;
    this.systemJobs.set(PLAYBOOK_SCHEDULE_JOB, parts.playbooks.onScheduledJob);
    this.#port = parts.port;
  }

  static async open(config: EngineConfig, options: EngineOptions = {}): Promise<Engine> {
    const clock = options.clock ?? systemClock;
    // Known once the server listens; tool grants hand CLI agents a URL on it.
    const port = { value: 0 };
    const install = await loadInstall(config.home);
    const db = await openDatabase(config.database);
    const wake = await createWake(db);
    const queue = new Queue(db, clock, wake);
    const tasks = new TaskStore(db, queue, clock);
    const events = new EngineEvents();
    const handlers = new Map<string, StageHandlers>();
    const inbox = new InboxStore(db, clock, events, tasks);
    const runner = new TaskRunner({
      db,
      clock,
      tasks,
      events,
      handlers: (kind) => handlers.get(kind),
      waitChecks: {
        approval: async (tx, task, reason) =>
          reason.kind === 'approval' &&
          (await inbox.get(task.tenantId, reason.approvalId, tx))?.status !== 'pending',
      },
    });
    const scheduler = new Scheduler(db, queue, clock);
    const vault = new Vault(
      db,
      options.keychain ?? systemKeychain(),
      `vault-${install.installId}`,
      clock,
    );
    const models = new ModelStore(db, vault, clock);
    let roleList: Promise<readonly Role[]> | undefined;
    const roles = () => {
      // A failed read is not cached, so fixing the files and asking again works.
      roleList ??= loadRoles(config.rolesDir).catch((error: unknown) => {
        roleList = undefined;
        throw error;
      });
      return roleList;
    };
    const chat = new ChatStore(db, clock, events);
    const agents = new AgentStore(db, clock, chat, roles);
    const memory = new MemoryStore(
      db,
      clock,
      options.embedder ?? localEmbedder(join(config.home, 'models'), clock),
    );
    const files = new WorkspaceFiles(db, clock, config.home);
    const goals = new GoalStore(db, clock, inbox);
    const attention = new Attention(db, clock, events, inbox);
    agents.onHired = async (tx, tenantId, agent, role) => {
      for (const goal of role?.standingGoals ?? []) {
        await goals.propose(tx, {
          tenantId,
          agentId: agent.id,
          text: goal,
          why: `A standing goal of the ${role?.name} role. Confirm it, edit it on the agent's page, or turn it down.`,
        });
      }
      await discoverNewData(tasks, tx, tenantId, agent, agent.access.connectors);
    };
    agents.onGranted = (tx, tenantId, agent, keys) =>
      discoverNewData(tasks, tx, tenantId, agent, keys);
    const grants = new ToolGrants(() => `http://127.0.0.1:${port.value}`);
    const sandbox = createSandbox(config, db, events, clock, files);
    const playbookStore = new PlaybookStore(db, clock, scheduler);
    const sandboxTools = [...shellTools(sandbox), ...fileTools(files)];
    const connectors = new Connectors({ db, vault, clock, composioUrl: config.composioUrl });
    const builtInTools = [
      webFetch,
      ...sandboxTools,
      ...memoryTools(memory),
      ...proactivityTools({ db, clock, inbox, goals }),
      ...teamTools({ db, clock, agents, roles }),
      ...playbookTools(playbookStore),
      browserTool(sandbox, events),
      codingTool({
        grants,
        home: config.home,
        lend: () => sandboxTools,
        subscriptions: (tenantId) => subscriptionsOf(db, tenantId),
      }),
    ];
    connectors.onActive = async (tenantId, key) => {
      for (const agent of await agents.list(tenantId)) {
        if (!agent.access.connectors.includes(key)) continue;
        await transaction(db, (tx) => discoverNewData(tasks, tx, tenantId, agent, [key]));
      }
    };
    const tools = toolCatalog(builtInTools, (tenantId, keys) =>
      connectors.toolsFor(tenantId, keys),
    );
    const chatDeps = {
      db,
      clock,
      events,
      tasks,
      runner,
      chat,
      agents,
      models,
      tools,
      files,
      grants,
      inbox,
      home: config.home,
    };
    const chatService = new ChatService(chatDeps);
    handlers.set(CHAT_TASK, chatHandlers(chatDeps));
    const watchDeps = { ...chatDeps, goals, attention };
    handlers.set(WATCH_TASK, watchHandlers(watchDeps));
    handlers.set(DISCOVER_TASK, discoverHandlers(watchDeps));
    handlers.set(REQUEST_TASK, requestHandlers(chatDeps));
    inbox.reactions.conflict = onConflictDecided(chatDeps);
    const playbookDeps = { ...chatDeps, store: playbookStore };
    handlers.set(PLAYBOOK_RUN_TASK, playbookRunHandlers(playbookDeps));
    handlers.set(PLAYBOOK_STEP_TASK, playbookStepHandlers(playbookDeps));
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
      models,
      agents,
      chat,
      chatService,
      memory,
      inbox,
      goals,
      attention,
      watch: watchDeps,
      roles,
      grants,
      port,
      files,
      sandbox,
      connectors,
      playbooks: new Playbooks(playbookDeps),
    });
  }

  /** The HTTP server calls this once it knows its port. */
  listeningOn(port: number): void {
    this.#port.value = port;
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
    await this.#ensureProactivitySchedule();
    this.scheduler.start();
  }

  /** Start the discovery report for an agent (PRO-6). */
  async discover(agentId: string): Promise<string> {
    const agent = await this.agents.get(this.tenantId, agentId);
    if (agent?.status !== 'active') throw new HireError('That agent is not working right now');
    const task = await transaction(this.db, (tx) =>
      startDiscovery(this.#watch.tasks, tx, this.tenantId, agent),
    );
    return task.id;
  }

  /** Digests and agents' regular checks run off one system schedule. */
  async #ensureProactivitySchedule(): Promise<void> {
    const existing = await this.db.kysely
      .selectFrom('schedules')
      .select('id')
      .where('tenant_id', '=', this.tenantId)
      .where('name', '=', PROACTIVITY_JOB)
      .executeTakeFirst();
    if (existing) return;
    await transaction(this.db, (tx) =>
      this.scheduler.create(tx, {
        tenantId: this.tenantId,
        name: PROACTIVITY_JOB,
        cron: '*/5 * * * *',
        timeZone: 'UTC',
        target: { lane: 'system', payload: { type: PROACTIVITY_JOB } },
      }),
    );
  }

  async stop(): Promise<void> {
    await this.scheduler.stop();
    await Promise.all(this.#workers.map((worker) => worker.stop()));
    this.sandbox.stopAll();
    await this.connectors.close();
    await this.memory.close();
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
