import {
  type AddMcpServer,
  type AddModelSource,
  Agent,
  AgentUsage,
  ArtifactVersion,
  Attachment,
  AttentionSettings,
  AvailableModel,
  ComposioSetup,
  Connector,
  ConnectStarted,
  type ConnectToolkit,
  type DecideInboxItem,
  DetectedSource,
  Goal,
  Health,
  type HireAgent,
  InboxItem,
  type InboxStatus,
  JournalEntry,
  Memory,
  Message,
  ModelAlias,
  ModelSource,
  type NewGoal,
  type NewMemory,
  type NewPlaybook,
  type NewSession,
  Playbook,
  PlaybookRun,
  RoleSummary,
  SandboxStatus,
  type SendMessage,
  Session,
  type SetComposioKey,
  Task,
  type TaskState,
  Toolkit,
  UpcomingRuns,
  type UpdateAgent,
  type UpdateGoal,
  type UpdateMemory,
  type UpdatePlaybook,
  Workspace,
  WorkspaceEntry,
} from '@dotkin/protocol';
import { z } from 'zod';

export class DotkinApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DotkinApiError';
  }
}

export interface ClientOptions {
  /** Engine origin, e.g. `http://127.0.0.1:4100`. Defaults to the page's own origin. */
  baseUrl?: string;
  /** Per-launch token. Pages served by the engine use its session cookie instead. */
  token?: string;
  fetch?: typeof fetch;
}

const ErrorBody = z.object({ error: z.string().optional(), message: z.string().optional() });
const Hired = z.object({ agent: Agent, session: Session });
const Sent = z.object({ message: Message, reply: Message });
const Paused = z.object({ paused: z.boolean() });
const NoContent = z.undefined();
const RunResult = z.object({ exitCode: z.number(), output: z.string() });

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Typed engine API client. Every response is validated: the SDK trusts nothing it receives. */
export class DotkinClient {
  readonly baseUrl: string;
  readonly #token: string | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? globalThis.location.origin;
    this.#token = options.token;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  health = () => this.#request(Health, 'GET', '/v1/health');

  tasks = {
    list: (filter: { state?: TaskState; sessionId?: string; limit?: number } = {}) =>
      this.#request(z.array(Task), 'GET', `/v1/tasks${query(filter)}`),
    get: (id: string) => this.#request(Task, 'GET', `/v1/tasks/${id}`),
    journal: (id: string) => this.#request(z.array(JournalEntry), 'GET', `/v1/tasks/${id}/journal`),
    pause: (id: string) => this.#request(NoContent, 'POST', `/v1/tasks/${id}/pause`),
    resume: (id: string) => this.#request(NoContent, 'POST', `/v1/tasks/${id}/resume`),
    kill: (id: string) => this.#request(NoContent, 'POST', `/v1/tasks/${id}/kill`),
  };

  roles = {
    list: () => this.#request(z.array(RoleSummary), 'GET', '/v1/roles'),
  };

  agents = {
    list: () => this.#request(z.array(Agent), 'GET', '/v1/agents'),
    get: (id: string) => this.#request(Agent, 'GET', `/v1/agents/${id}`),
    hire: (input: HireAgent) => this.#request(Hired, 'POST', '/v1/agents', input),
    update: (id: string, change: UpdateAgent) =>
      this.#request(Agent, 'PATCH', `/v1/agents/${id}`, change),
    fire: (id: string) => this.#request(NoContent, 'DELETE', `/v1/agents/${id}`),
    usage: (id: string) => this.#request(AgentUsage, 'GET', `/v1/agents/${id}/usage`),
    paused: () => this.#request(Paused, 'GET', '/v1/agents/paused'),
    pauseAll: () => this.#request(NoContent, 'POST', '/v1/agents/pause'),
    resumeAll: () => this.#request(NoContent, 'POST', '/v1/agents/resume'),
  };

  models = {
    sources: () => this.#request(z.array(ModelSource), 'GET', '/v1/models/sources'),
    addSource: (input: AddModelSource) =>
      this.#request(ModelSource, 'POST', '/v1/models/sources', input),
    removeSource: (id: string) => this.#request(NoContent, 'DELETE', `/v1/models/sources/${id}`),
    available: (sourceId: string) =>
      this.#request(z.array(AvailableModel), 'GET', `/v1/models/sources/${sourceId}/models`),
    detect: () => this.#request(z.array(DetectedSource), 'GET', '/v1/models/detect'),
    aliases: () => this.#request(z.array(ModelAlias), 'GET', '/v1/models/aliases'),
    setAlias: (alias: ModelAlias) => this.#request(NoContent, 'PUT', '/v1/models/aliases', alias),
  };

  sessions = {
    list: (agentId?: string) =>
      this.#request(z.array(Session), 'GET', `/v1/sessions${query({ agentId })}`),
    create: (input: NewSession) => this.#request(Session, 'POST', '/v1/sessions', input),
    messages: (id: string) => this.#request(z.array(Message), 'GET', `/v1/sessions/${id}/messages`),
    send: (id: string, input: SendMessage) =>
      this.#request(Sent, 'POST', `/v1/sessions/${id}/messages`, input),
    /** Upload a file to attach to the next message (CHAT-3). */
    upload: (id: string, file: Blob, name: string) =>
      this.#request(Attachment, 'POST', `/v1/sessions/${id}/uploads${query({ name })}`, file),
  };

  workspaces = {
    list: () => this.#request(z.array(Workspace), 'GET', '/v1/workspaces'),
    files: (id: string, path = '') =>
      this.#request(z.array(WorkspaceEntry), 'GET', `/v1/workspaces/${id}/files${query({ path })}`),
    /** URL of a file's bytes, for previews and downloads (same-origin, cookie-authenticated). */
    contentUrl: (id: string, path: string) =>
      new URL(`/v1/workspaces/${id}/content${query({ path })}`, this.baseUrl).toString(),
    versions: (id: string, path: string) =>
      this.#request(
        z.array(ArtifactVersion),
        'GET',
        `/v1/workspaces/${id}/versions${query({ path })}`,
      ),
    versionUrl: (id: string, versionId: string) =>
      new URL(`/v1/workspaces/${id}/versions/${versionId}`, this.baseUrl).toString(),
    remove: (id: string, path: string) =>
      this.#request(NoContent, 'DELETE', `/v1/workspaces/${id}/content${query({ path })}`),
    sandbox: (id: string) => this.#request(SandboxStatus, 'GET', `/v1/workspaces/${id}/sandbox`),
    /** Run a command as the user, from the terminal pane. Output streams as events. */
    run: (id: string, command: string) =>
      this.#request(RunResult, 'POST', `/v1/workspaces/${id}/sandbox/run`, { command }),
    pauseSandbox: (id: string) =>
      this.#request(NoContent, 'POST', `/v1/workspaces/${id}/sandbox/pause`),
  };

  messages = {
    stop: (id: string) => this.#request(NoContent, 'POST', `/v1/messages/${id}/stop`),
    retry: (id: string) => this.#request(Message, 'POST', `/v1/messages/${id}/retry`),
  };

  memories = {
    /** Newest first, or best match first with `q`. With `agentId`: its own plus shared ones. */
    list: (filter: { agentId?: string; q?: string; limit?: number } = {}) =>
      this.#request(z.array(Memory), 'GET', `/v1/memories${query(filter)}`),
    add: (input: NewMemory) => this.#request(Memory, 'POST', '/v1/memories', input),
    update: (id: string, change: UpdateMemory) =>
      this.#request(Memory, 'PATCH', `/v1/memories/${id}`, change),
    delete: (id: string) => this.#request(NoContent, 'DELETE', `/v1/memories/${id}`),
  };

  goals = {
    list: (agentId: string) => this.#request(z.array(Goal), 'GET', `/v1/agents/${agentId}/goals`),
    add: (agentId: string, goal: NewGoal) =>
      this.#request(Goal, 'POST', `/v1/agents/${agentId}/goals`, goal),
    update: (id: string, change: UpdateGoal) =>
      this.#request(Goal, 'PATCH', `/v1/goals/${id}`, change),
  };

  /** Start an agent's discovery report on the data it can reach (PRO-6). */
  discover = (agentId: string) =>
    this.#request(z.object({ taskId: z.string() }), 'POST', `/v1/agents/${agentId}/discover`);

  attention = {
    get: () => this.#request(AttentionSettings, 'GET', '/v1/settings/attention'),
    set: (settings: AttentionSettings) =>
      this.#request(AttentionSettings, 'PUT', '/v1/settings/attention', settings),
  };

  inbox = {
    list: (filter: { status?: InboxStatus; agentId?: string; limit?: number } = {}) =>
      this.#request(z.array(InboxItem), 'GET', `/v1/inbox${query(filter)}`),
    decide: (id: string, decision: DecideInboxItem) =>
      this.#request(InboxItem, 'POST', `/v1/inbox/${id}/decide`, decision),
  };

  connectors = {
    list: () => this.#request(z.array(Connector), 'GET', '/v1/connectors'),
    /** Check sign-ins in progress; poll this while the user signs in. */
    refresh: () => this.#request(z.array(Connector), 'POST', '/v1/connectors/refresh'),
    remove: (id: string) => this.#request(NoContent, 'DELETE', `/v1/connectors/${id}`),
    composio: () => this.#request(ComposioSetup, 'GET', '/v1/connectors/composio'),
    setComposioKey: (input: SetComposioKey) =>
      this.#request(NoContent, 'PUT', '/v1/connectors/composio/key', input),
    toolkits: (search?: string) =>
      this.#request(
        z.array(Toolkit),
        'GET',
        `/v1/connectors/composio/toolkits${query({ search })}`,
      ),
    /** Start signing in: open the returned `redirectUrl` in the browser. */
    connect: (input: ConnectToolkit) =>
      this.#request(ConnectStarted, 'POST', '/v1/connectors/composio/connect', input),
    addMcpServer: (input: AddMcpServer) =>
      this.#request(Connector, 'POST', '/v1/connectors/mcp', input),
  };

  playbooks = {
    list: (filter: { agentId?: string } = {}) =>
      this.#request(z.array(Playbook), 'GET', `/v1/playbooks${query(filter)}`),
    get: (id: string) => this.#request(Playbook, 'GET', `/v1/playbooks/${id}`),
    create: (input: NewPlaybook) => this.#request(Playbook, 'POST', '/v1/playbooks', input),
    update: (id: string, change: UpdatePlaybook) =>
      this.#request(Playbook, 'PATCH', `/v1/playbooks/${id}`, change),
    remove: (id: string) => this.#request(NoContent, 'DELETE', `/v1/playbooks/${id}`),
    /** "Run now" (PB-4). */
    run: (id: string) => this.#request(PlaybookRun, 'POST', `/v1/playbooks/${id}/run`),
    runs: (id: string, limit?: number) =>
      this.#request(z.array(PlaybookRun), 'GET', `/v1/playbooks/${id}/runs${query({ limit })}`),
    /** The next times a schedule fires, in epoch ms. */
    preview: (cron: string, timeZone: string) =>
      this.#request(UpcomingRuns, 'GET', `/v1/schedule-preview${query({ cron, timeZone })}`),
  };

  async #request<T extends z.ZodType>(
    schema: T,
    method: Method,
    path: string,
    body?: unknown,
  ): Promise<z.infer<T>> {
    const headers: Record<string, string> = {};
    if (this.#token) headers.authorization = `Bearer ${this.#token}`;
    const raw = body instanceof Blob;
    if (body !== undefined) {
      headers['content-type'] = raw ? 'application/octet-stream' : 'application/json';
    }
    const response = await this.#fetch(new URL(path, this.baseUrl), {
      method,
      headers,
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      credentials: 'same-origin',
    });
    const text = await response.text();
    const json: unknown = text ? JSON.parse(text) : undefined;
    if (!response.ok) {
      const error = ErrorBody.safeParse(json);
      const message =
        (error.success && (error.data.error ?? error.data.message)) || response.statusText;
      throw new DotkinApiError(response.status, message);
    }
    return schema.parse(json);
  }
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}
