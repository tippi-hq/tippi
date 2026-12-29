import { delimiter, join } from 'node:path';
import { AgentStore } from './agents/agent-store.js';
import { loadRoles, type Role } from './agents/roles.js';
import { type BrowserSetup, createBrowserSetup } from './browser/setup.js';
import { Approvals, approvalDecided } from './chat/approvals.js';
import { assignTool } from './chat/assign-tool.js';
import { ChatAssignments } from './chat/assignments.js';
import { AutoArchive } from './chat/auto-archive.js';
import { ChatStore } from './chat/chat-store.js';
import { CHAT_TASK, ChatService, chatHandlers } from './chat/chat-task.js';
import { ChatNamer } from './chat/chat-title.js';
import { RecentChats } from './chat/recent-chats.js';
import { CodexDownload } from './cli-agents/codex-download.js';
import { CodexInstall } from './cli-agents/codex-install.js';
import { KeptAgents } from './cli-agents/kept-agents.js';
import { ToolGrants } from './cli-agents/tool-grants.js';
import { type Clock, systemClock } from './clock.js';
import type { EngineConfig } from './config.js';
import { Connectors } from './connectors/connectors.js';
import { SIGN_IN_PATH } from './connectors/mcp-servers.js';
import { Registry } from './connectors/registry.js';
import { type Db, openDatabase } from './db/database.js';
import { EngineEvents } from './events.js';
import { type Install, loadInstall } from './install.js';
import { log } from './log.js';
import { type Embedder, localEmbedder } from './memory/embedder.js';
import { MemoryStore } from './memory/memory-store.js';
import { ModelStore } from './models/model-store.js';
import { SignIns } from './models/sign-ins.js';
import { Notifier } from './notifications/notifier.js';
import { unreadUpdates } from './notifications/updates.js';
import { PdfPasswords, pdfTools } from './pdf/tools.js';
import { permissionTools } from './permissions/tools.js';
import { machineName } from './phones/machine-name.js';
import { PhoneNews } from './phones/phone-news.js';
import { PhoneStore } from './phones/phone-store.js';
import { Phones } from './phones/phones.js';
import { isAtComputer } from './phones/presence.js';
import { type RelayClient, relayClient } from './phones/relay-client.js';
import { Uploads } from './phones/uploads.js';
import { type WakePhone, wakeThrough } from './phones/wake.js';
import { addedFolders, SYSTEM_FOLDERS } from './projects/added-folders.js';
import { Artifacts } from './projects/artifacts.js';
import { ProjectFiles } from './projects/files.js';
import { ProjectLifecycle } from './projects/lifecycle.js';
import { moveProjectFolders, removeOldFiles } from './projects/migrate.js';
import { moveOldArtifacts } from './projects/old-artifacts.js';
import { ProjectStore } from './projects/project-store.js';
import { projectTools } from './projects/tools.js';
import { type Job, LANES } from './queue/job.js';
import { Queue } from './queue/queue.js';
import { createWake, type Wake } from './queue/wake.js';
import { type JobContext, LaneWorker } from './queue/worker.js';
import type { Sandbox } from './sandbox/sandbox.js';
import { createSandbox, subscriptionsOf } from './sandbox/setup.js';
import { FIRE_JOB, JobStore } from './schedules/job-store.js';
import { systemTimeZone } from './schedules/rule.js';
import { runHandlers } from './schedules/run-task.js';
import { RETRY_JOB, Runs, SCHEDULED_RUN } from './schedules/runs.js';
import { Scheduler } from './schedules/scheduler.js';
import { scheduleTools } from './schedules/tools.js';
import { type Keychain, systemKeychain } from './secrets/keychain.js';
import { Vault } from './secrets/vault.js';
import { CLEANUP_JOB, runCleanup, scheduleCleanup } from './snapshots/cleanup.js';
import { gitFinder } from './snapshots/find-git.js';
import { Snapshots } from './snapshots/snapshots.js';
import { storeFiles, storeKnown } from './snapshots/stores.js';
import { snapshotTools } from './snapshots/tools.js';
import { type TaskHandlers, TaskRunner } from './tasks/runner.js';
import { StepGate } from './tasks/step-gate.js';
import { TaskStore } from './tasks/task-store.js';
import { REQUEST_TASK, requestHandlers } from './team/requests.js';
import { teamTools } from './team/tools.js';
import { artifactTools } from './tools/artifacts.js';
import { toolCatalog } from './tools/catalog.js';
import { codingTool } from './tools/coding.js';
import { fileTools } from './tools/files.js';
import { memoryTools } from './tools/memory.js';
import { shellTools } from './tools/shell.js';
import { webFetch } from './tools/web-fetch.js';
import { AppPackages } from './updates/app-package.js';
import { EngineFolders, publicKey, SYSTEM, UPDATE_KEY } from './updates/feed.js';
import { Updater } from './updates/updater.js';

interface EngineParts {
  config: EngineConfig;
  install: Install;
  db: Db;
  wake: Wake;
  queue: Queue;
  tasks: TaskStore;
  runner: TaskRunner;
  events: EngineEvents;
  clock: Clock;
  models: ModelStore;
  agents: AgentStore;
  projects: ProjectStore;
  lifecycle: ProjectLifecycle;
  chat: ChatStore;
  chatService: ChatService;
  assignments: ChatAssignments;
  memory: MemoryStore;
  roles: () => Promise<readonly Role[]>;
  grants: ToolGrants;
  kept: KeptAgents;
  codex: CodexInstall;
  signIns: SignIns;
  port: { value: number };
  files: ProjectFiles;
  artifacts: Artifacts;
  approvals: Approvals;
  sandbox: Sandbox;
  snapshots: Snapshots;
  connectors: Connectors;
  notifier: Notifier;
  jobs: JobStore;
  runs: Runs;
  scheduler: Scheduler;
  zone: { value: string };
  updater: Updater;
  recentChats: RecentChats;
  browser: BrowserSetup;
  pdfPasswords: PdfPasswords;
  autoArchive: AutoArchive;
  phones: Phones;
  phoneStore: PhoneStore;
  phoneNews: PhoneNews;
  uploads: Uploads;
}

/** How often to look for the Mac moving time zones. */
const ZONE_CHECK_MS = 60_000;

export interface EngineOptions {
  clock?: Clock;
  /** Tests pass an in-memory keychain; the app uses the OS keychain. */
  keychain?: Keychain;
  /** Tests pass a fake; the app runs a local model, loaded on first use. */
  embedder?: Embedder;
  /** Tests pass one that downloads from a fake registry. */
  codex?: CodexInstall;
  /** Tests pass a fake; the app connects to the relay in its settings. */
  relay?: RelayClient;
  /** Tests pass a fake; the app asks tippi's relay. */
  wakePhone?: WakePhone;
  /** Tests say who is there; the app asks macOS. */
  isAtComputer?: () => Promise<boolean>;
}

/** The composition root: wires the plain-TypeScript core. Nest only exposes it over HTTP. */
export class Engine {
  readonly config: EngineConfig;
  readonly install: Install;
  readonly db: Db;
  readonly queue: Queue;
  readonly tasks: TaskStore;
  readonly runner: TaskRunner;
  readonly events: EngineEvents;
  readonly clock: Clock;
  readonly models: ModelStore;
  readonly agents: AgentStore;
  /** Projects, their picks and added folders (TP-280). */
  readonly projects: ProjectStore;
  readonly lifecycle: ProjectLifecycle;
  readonly chat: ChatStore;
  readonly chatService: ChatService;
  /** Chats changing hands between agents (CHAT-5). */
  readonly assignments: ChatAssignments;
  readonly memory: MemoryStore;
  readonly approvals: Approvals;
  /** Role templates, read once and cached. */
  readonly roles: () => Promise<readonly Role[]>;
  /** Tools lent to CLI agents over MCP, per task. */
  readonly grants: ToolGrants;
  /** CLI agents left open between a chat's replies. */
  readonly kept: KeptAgents;
  /** The Codex CLI, installed on first use (MOD-2). */
  readonly codex: CodexInstall;
  /** Sign-ins to subscriptions and OpenRouter, from the first run (J1). */
  readonly signIns: SignIns;
  /** Project folders on this machine (WS-2). */
  readonly files: ProjectFiles;
  /** What agents made for the user, per chat, with every version (WS-8). */
  readonly artifacts: Artifacts;
  /** Runs commands and coding agents sandboxed to their project (WS-3). */
  readonly sandbox: Sandbox;
  /** Undo for project files (WS-11). */
  readonly snapshots: Snapshots;
  /** Composio toolkits and MCP servers (J8). */
  readonly connectors: Connectors;
  /** Notifications for the user's channels (APP-1a). */
  readonly notifier: Notifier;
  /** Scheduled jobs (TP-248). */
  readonly jobs: JobStore;
  readonly runs: Runs;
  readonly scheduler: Scheduler;
  /** Engine and app updates, in tippi's own app (TP-266). */
  readonly updater: Updater;
  /** The machine's time zone, which jobs without a pinned zone follow. */
  readonly #zone: { value: string };
  #zoneWatch: NodeJS.Timeout | undefined;
  /** The Mac menu bar's list of chats (APP-1). */
  readonly recentChats: RecentChats;
  /** The agents' browser and the Chrome it runs (TP-301). */
  readonly browser: BrowserSetup;
  /** Passwords the user typed to unlock PDFs, per chat, in memory only (TP-308). */
  readonly pdfPasswords: PdfPasswords;
  /** Archives chats left without activity (TP-246). */
  readonly autoArchive: AutoArchive;
  /** Paired phones, and the relay that links them (RLY-1, RLY-5). */
  readonly phones: Phones;
  readonly phoneStore: PhoneStore;
  /** What the phones have yet to be told (APP-2). */
  readonly phoneNews: PhoneNews;
  /** Files on their way from a phone (CHAT-3). */
  readonly uploads: Uploads;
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
    this.events = parts.events;
    this.clock = parts.clock;
    this.models = parts.models;
    this.agents = parts.agents;
    this.projects = parts.projects;
    this.lifecycle = parts.lifecycle;
    this.chat = parts.chat;
    this.chatService = parts.chatService;
    this.assignments = parts.assignments;
    this.memory = parts.memory;
    this.roles = parts.roles;
    this.grants = parts.grants;
    this.kept = parts.kept;
    this.codex = parts.codex;
    this.signIns = parts.signIns;
    this.files = parts.files;
    this.artifacts = parts.artifacts;
    this.sandbox = parts.sandbox;
    this.snapshots = parts.snapshots;
    this.approvals = parts.approvals;
    this.connectors = parts.connectors;
    this.notifier = parts.notifier;
    this.jobs = parts.jobs;
    this.runs = parts.runs;
    this.scheduler = parts.scheduler;
    this.updater = parts.updater;
    this.#zone = parts.zone;
    this.recentChats = parts.recentChats;
    this.browser = parts.browser;
    this.pdfPasswords = parts.pdfPasswords;
    this.autoArchive = parts.autoArchive;
    this.phones = parts.phones;
    this.phoneStore = parts.phoneStore;
    this.phoneNews = parts.phoneNews;
    this.uploads = parts.uploads;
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
    const handlers = new Map<string, TaskHandlers>();
    const gate = new StepGate();
    const approvals = new Approvals(db, clock, events, tasks);
    const runner = new TaskRunner({
      db,
      clock,
      tasks,
      events,
      handlers: (kind) => handlers.get(kind),
      waitChecks: { approval: approvalDecided(approvals) },
      stopped: (tx, task) => assignments.replyStopped(tx, task),
      gate,
    });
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
    const projects = new ProjectStore({
      db,
      clock,
      events,
      folders: {
        home: config.userHome,
        tippiHome: config.home,
        projectsRoot: config.projects,
        runsFrom: async () => [
          ...SYSTEM_FOLDERS,
          ...(await sandbox.path()).split(delimiter),
          // tippi itself, on Linux: agents must not be able to replace it.
          ...(process.env.APPIMAGE ? [process.env.APPIMAGE] : []),
        ],
      },
    });
    const agents = new AgentStore(db, clock, chat, projects, roles, (tenantId) =>
      models.defaultChain(tenantId),
    );
    const assignments = new ChatAssignments({
      db,
      queue,
      tasks,
      chat,
      agents,
      projects,
      runner,
    });
    const memory = new MemoryStore(
      db,
      clock,
      options.embedder ?? localEmbedder(join(config.home, 'models'), clock),
    );
    await moveProjectFolders(config.home, config.projects);
    removeOldFiles(config.home).catch((error: unknown) =>
      log.warn('engine.old_files_left', { error: String(error) }),
    );
    const files = new ProjectFiles(config.projects);
    const artifacts = new Artifacts(db, clock, files);
    await moveOldArtifacts(db, files);
    const grants = new ToolGrants(() => `http://127.0.0.1:${port.value}`);
    const kept = new KeptAgents();
    const download =
      process.platform === 'win32'
        ? new CodexDownload(join(config.home, 'tools', 'codex'))
        : undefined;
    const codex = options.codex ?? new CodexInstall({ download });
    const sandbox = createSandbox(config, db, events);
    sandbox
      .stopLeftovers()
      .catch((error: unknown) => log.warn('sandbox.leftovers_failed', { error: String(error) }));
    const snapshots = new Snapshots({
      store: join(config.home, 'snapshots'),
      files: (key) => storeFiles(db, (projectId) => files.root(projectId), key),
      known: (key) => storeKnown(db, key),
      folders: (projectId) => addedFolders(db, projectId),
      clock,
      git: gitFinder(() => sandbox.path()),
    });
    const connectors = new Connectors({
      db,
      vault,
      clock,
      projects,
      composioUrl: config.composioUrl,
      registry: new Registry({
        url: config.registryUrl,
        file: join(config.home, 'registry.json'),
        clock,
      }),
      // By name, not address: some servers accept only that for an app on the user's computer.
      signInReturnUrl: () => `http://localhost:${port.value}${SIGN_IN_PATH}`,
    });
    const zone = { value: systemTimeZone() };
    const jobs = new JobStore({ db, clock, queue, events, zone: () => zone.value });
    const runs = new Runs({ db, clock, queue, tasks, chat, agents, jobs, projects });
    const scheduler = new Scheduler({ db, clock, agents, projects, jobs, runs });
    const browser = createBrowserSetup({
      home: config.home,
      tenantId: install.tenantId,
      db,
      clock,
      events,
      chat,
      approvals,
      files,
    });
    const pdfPasswords = new PdfPasswords();
    const builtInTools = [
      webFetch,
      ...shellTools({ sandbox, snapshots, files }),
      ...fileTools(db, files, artifacts, snapshots),
      ...artifactTools(db, files, artifacts),
      ...snapshotTools(snapshots, sandbox),
      ...memoryTools(memory),
      ...teamTools({ db, clock, agents, projects, roles }),
      ...projectTools({
        db,
        projects,
        chat,
        agentNames: async (tenantId) =>
          new Map((await agents.list(tenantId)).map((agent) => [agent.id, agent.name])),
      }),
      assignTool({ db, clock, models, sandbox, codex, tasks, chat, agents, projects, assignments }),
      ...permissionTools(db),
      ...scheduleTools({ db, clock, jobs, scheduler, chat, agents, projects, tasks }),
      codingTool({
        codex,
        sandbox,
        snapshots,
        subscriptions: (tenantId) => subscriptionsOf(db, tenantId),
      }),
      ...browser.tools,
      ...pdfTools({
        db,
        files,
        passwords: pdfPasswords,
        toolsOf: async (tenantId, taskId) => (await tasks.get(tenantId, taskId))?.scope.tools ?? [],
      }),
    ];
    const tools = toolCatalog(builtInTools, (tenantId, projectId, keys) =>
      connectors.toolsFor(tenantId, projectId, keys),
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
      artifacts,
      grants,
      kept,
      codex,
      approvals,
      jobs,
      sandbox,
      snapshots,
      projects,
      namer: new ChatNamer({ db, clock, models, sandbox, codex, chat }),
    };
    const chatService = new ChatService(chatDeps);
    handlers.set(CHAT_TASK, chatHandlers(chatDeps));
    handlers.set(REQUEST_TASK, requestHandlers(chatDeps));
    handlers.set(SCHEDULED_RUN, runHandlers({ ...chatDeps, runs }));
    const phoneStore = new PhoneStore(db, vault, clock, install.tenantId);
    const phones: Phones = new Phones({
      store: phoneStore,
      client: options.relay ?? relayClient,
      events,
      tenantId: install.tenantId,
      machineName,
      onLeft: (id) => phoneNews.forget(id),
    });
    const phoneNews = new PhoneNews({
      store: phoneStore,
      clock,
      wake: options.wakePhone ?? wakeThrough(config.pushUrl),
      isAtComputer: options.isAtComputer ?? isAtComputer,
      isWatching: (id) => phones.isWatching(id),
      isUnread: async (sessionId) =>
        (await chat.getSession(install.tenantId, sessionId))?.unread ?? false,
      hasUpdates: async (sessionId, types) =>
        (await unreadUpdates(db, install.tenantId, sessionId)).some(({ type }) => types[type]),
    });
    return new Engine({
      config,
      install,
      db,
      wake,
      queue,
      tasks,
      runner,
      events,
      clock,
      models,
      agents,
      projects,
      lifecycle: new ProjectLifecycle({
        db,
        clock,
        events,
        projects,
        chat,
        scheduler,
        runner,
        sandbox,
        files,
        artifacts,
        snapshots,
        browsers: browser.browsers,
        tippiHome: config.home,
      }),
      chat,
      chatService,
      assignments,
      memory,
      approvals,
      roles,
      grants,
      kept,
      codex,
      signIns: new SignIns({ tenantId: install.tenantId, models, codex, sandbox }),
      port,
      files,
      artifacts,
      sandbox,
      snapshots,
      connectors,
      notifier: new Notifier({ db, clock, events, agents, chat, approvals }),
      jobs,
      runs,
      scheduler,
      zone,
      updater: new Updater({
        db,
        clock,
        events,
        tenantId: install.tenantId,
        release: config.release,
        feedUrl: config.updatesUrl,
        updaterDone: config.updaterDone,
        system: SYSTEM,
        folders: new EngineFolders(join(config.home, 'engines')),
        packages: new AppPackages(join(config.home, 'app-update')),
        key: publicKey(UPDATE_KEY),
        fetch: globalThis.fetch,
        gate,
      }),
      recentChats: new RecentChats({ db, events, approvals }),
      browser,
      pdfPasswords,
      autoArchive: new AutoArchive({ db, clock, queue, chat }),
      phones,
      phoneStore,
      phoneNews,
      uploads: new Uploads(join(config.home, 'uploads'), clock),
    });
  }

  /** The HTTP server calls this once it knows its port. */
  listeningOn(port: number): void {
    this.#port.value = port;
  }

  get tenantId(): string {
    return this.install.tenantId;
  }

  /** The zone jobs follow unless they pin one. */
  get timeZone(): string {
    return this.#zone.value;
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
        { onDead: (job, error) => this.#dead(job, error) },
      );
      worker.start();
      this.#workers.push(worker);
    }
    await scheduleCleanup(this.db, this.queue, this.tenantId, this.clock.now());
    await this.autoArchive.soon(this.tenantId);
    await this.browser.start();
    this.notifier.startPhones(this.tenantId, (notice, noticeFor) =>
      this.phoneNews.take(notice, noticeFor),
    );
    this.phones.start();
    this.uploads.start();
    // Prompts read times in the process's zone: make it the Mac's, whatever TZ the engine got.
    process.env.TZ = this.#zone.value;
    this.#zoneWatch = setInterval(() => this.#checkZone(), ZONE_CHECK_MS);
    this.#zoneWatch.unref();
  }

  /** The Mac moved zones: Node keeps its first zone unless TZ changes, and jobs move along. */
  #checkZone(): void {
    const zone = systemTimeZone();
    if (zone === this.#zone.value) return;
    log.info('engine.zone_changed', {});
    this.#zone.value = zone;
    process.env.TZ = zone;
    this.scheduler.rezone().catch((error: unknown) => log.error('schedule.rezone_failed', error));
  }

  async stop(): Promise<void> {
    clearInterval(this.#zoneWatch);
    await this.chatService.close();
    this.updater.stop();
    this.signIns.close();
    this.codex.close();
    this.phones.stop();
    this.uploads.stop();
    this.phoneNews.stop();
    await Promise.all(this.#workers.map((worker) => worker.stop()));
    this.sandbox.stopAll();
    await this.browser.close();
    await this.connectors.close();
    await this.memory.close();
    await this.#wake.close();
    await this.db.close();
  }

  #dead(job: Job, error: unknown): Promise<void> {
    if (job.kind === FIRE_JOB || job.kind === RETRY_JOB) return this.runs.lost(job);
    return this.runner.onDead(job, error);
  }

  #route(job: Job, context: JobContext): Promise<void> {
    if (job.taskId) return this.runner.handle(job, context);
    if (job.kind === FIRE_JOB) return this.runs.fire(job, context);
    if (job.kind === RETRY_JOB) return this.runs.retry(job, context);
    if (ChatAssignments.owns(job)) return this.assignments.run(job);
    if (AutoArchive.owns(job)) return this.autoArchive.run(job.tenantId, context);
    if (job.kind === CLEANUP_JOB) {
      return runCleanup(this.snapshots, this.queue, this.tenantId, () => this.clock.now(), context);
    }
    log.warn('job.no_handler', { jobId: job.id, kind: job.kind });
    throw new Error(`No handler for job ${job.id}`);
  }
}
