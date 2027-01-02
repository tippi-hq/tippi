import {
  type AddMcpServer,
  type AddModelSource,
  Agent,
  AgentUsage,
  AppPreferences,
  Approval,
  Artifact,
  type AssignChat,
  Attachment,
  AuthConfig,
  AvailableModel,
  BrowserState,
  ChromeSetup,
  CodexStatus,
  ComposioSetup,
  Connector,
  type ConnectRegistry,
  ConnectStarted,
  type ConnectToolkit,
  type DecideApproval,
  DetectedSource,
  FileLocation,
  Health,
  type HireAgent,
  InterpretedSchedule,
  JournalEntry,
  MAX_UPLOAD_BYTES,
  Memory,
  Message,
  ModelSource,
  type NewMemory,
  type NewProject,
  type NewSession,
  NotificationSettings,
  PairingCodes,
  PermissionSettings,
  type PhoneNotificationSettings,
  PhoneNotifications,
  PhonesStatus,
  Project,
  ProjectEntry,
  RegistryList,
  type ReplaceKey,
  RoleSummary,
  ScheduledJob,
  SearchHit,
  type SendMessage,
  Session,
  type SetComposioKey,
  type SetPermissionMode,
  type ShowCodes,
  type SignInKind,
  SignInStatus,
  SubscriptionSourceKind,
  Task,
  type TaskState,
  TeamSettings,
  Toolkit,
  type UpdateAgent,
  type UpdateAppPreferences,
  type UpdateConnector,
  type UpdateMemory,
  type UpdateProject,
  type UpdateScheduledJob,
  type UpdateSession,
  type UpdateSettings,
  UpdateStatus,
  UploadProgress,
  WorkspaceSettings,
} from '@tippi/protocol';
import { z } from 'zod';

export class TippiApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'TippiApiError';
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
const NoContent = z.undefined();
const RunResult = z.object({ exitCode: z.number(), output: z.string() });

/** What the link to a phone takes at once. */
const PIECE_BYTES = 1024 * 1024;

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Typed engine API client. Every response is validated: the SDK trusts nothing it receives. */
export class TippiClient {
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
  };

  models = {
    sources: () => this.#request(z.array(ModelSource), 'GET', '/v1/models/sources'),
    addSource: (input: AddModelSource) =>
      this.#request(ModelSource, 'POST', '/v1/models/sources', input),
    verify: (input: AddModelSource) =>
      this.#request(z.array(AvailableModel), 'POST', '/v1/models/verify', input),
    removeSource: (id: string) => this.#request(NoContent, 'DELETE', `/v1/models/sources/${id}`),
    available: (sourceId: string) =>
      this.#request(z.array(AvailableModel), 'GET', `/v1/models/sources/${sourceId}/models`),
    detect: () => this.#request(z.array(DetectedSource), 'GET', '/v1/models/detect'),
    subscriptions: () =>
      this.#request(z.array(SubscriptionSourceKind), 'GET', '/v1/models/subscriptions'),
    codex: () => this.#request(CodexStatus, 'GET', '/v1/models/codex'),
    signIn: (kind: SignInKind) =>
      this.#request(SignInStatus, 'POST', '/v1/models/sign-in', { kind }),
    signInStatus: (kind: SignInKind) =>
      this.#request(SignInStatus, 'GET', `/v1/models/sign-in/${kind}`),
    cancelSignIn: (kind: SignInKind) =>
      this.#request(NoContent, 'DELETE', `/v1/models/sign-in/${kind}`),
    downloadCodex: () => this.#request(CodexStatus, 'POST', '/v1/models/codex/download'),
  };

  sessions = {
    /** The latest 200 chats, every pinned one and older unread ones, of one agent or project if asked. */
    list: (filter: { agentId?: string; projectId?: string } = {}) =>
      this.#request(z.array(Session), 'GET', `/v1/sessions${query(filter)}`),
    create: (input: NewSession) => this.#request(Session, 'POST', '/v1/sessions', input),
    /** Rename the chat, archive it or bring it back, or pin or unpin it. */
    update: (id: string, input: UpdateSession) =>
      this.#request(Session, 'PATCH', `/v1/sessions/${id}`, input),
    /** Delete the chat for good, with its files and scheduled jobs. */
    remove: (id: string) => this.#request(NoContent, 'DELETE', `/v1/sessions/${id}`),
    /** The user opened the chat: it is read in every app. */
    markSeen: (id: string) => this.#request(NoContent, 'POST', `/v1/sessions/${id}/seen`),
    /** The chat's own permission mode, or null for its agent's; applies from the next message. */
    setPermissionMode: (id: string, input: SetPermissionMode) =>
      this.#request(NoContent, 'PUT', `/v1/sessions/${id}/permission-mode`, input),
    /** Assign the chat to another agent, which takes over once the reply under way is complete. */
    assign: (id: string, input: AssignChat) =>
      this.#request(Session, 'PUT', `/v1/sessions/${id}/agent`, input),
    messages: (id: string) => this.#request(z.array(Message), 'GET', `/v1/sessions/${id}/messages`),
    send: (id: string, input: SendMessage) =>
      this.#request(Sent, 'POST', `/v1/sessions/${id}/messages`, input),
    /** Upload a file to attach to the next message (CHAT-3). */
    upload: (id: string, file: Blob, name: string) =>
      this.#request(Attachment, 'POST', `/v1/sessions/${id}/uploads${query({ name })}`, file),
    /**
     * The same from a phone, whose link carries only so much at once. Called again with the same
     * `uploadId`, a UUID, it goes on where it was, and attaches the file only once. After `signal`
     * nothing more is sent or attached.
     */
    uploadInPieces: async (
      id: string,
      file: Blob,
      name: string,
      uploadId: string,
      signal?: AbortSignal,
    ) => {
      if (file.size === 0) throw new TippiApiError(400, `${name} is empty`);
      if (file.size > MAX_UPLOAD_BYTES) throw new TippiApiError(413, `${name} is over 50 MB`);
      const upload = `/v1/uploads/${uploadId}`;
      let { size, attachment } = await this.#request(UploadProgress, 'GET', upload);
      while (!attachment && size < file.size) {
        signal?.throwIfAborted();
        const piece = file.slice(size, size + PIECE_BYTES);
        const added = await this.#request(
          UploadProgress,
          'PUT',
          upload + query({ at: size }),
          piece,
        );
        // An engine that takes nothing would otherwise be asked forever.
        if (added.size <= size) throw new Error('The file could not be uploaded');
        ({ size, attachment } = added);
      }
      if (attachment) return attachment;
      signal?.throwIfAborted();
      const attach = `/v1/sessions/${id}/uploads${query({ name, upload: uploadId })}`;
      return this.#request(Attachment, 'POST', attach);
    },
    /** What the chat's agents made for the user, last changed first (TP-310). */
    artifacts: (id: string) =>
      this.#request(z.array(Artifact), 'GET', `/v1/sessions/${id}/artifacts`),
    /** Delete an artifact with all its versions. */
    removeArtifact: (id: string, path: string) =>
      this.#request(NoContent, 'DELETE', `/v1/sessions/${id}/artifacts${query({ path })}`),
    /** Copy the chat's artifacts into a new folder inside `folder`; answers where they are. */
    exportArtifacts: (id: string, folder: string) =>
      this.#request(FileLocation, 'POST', `/v1/sessions/${id}/artifacts/export`, { folder }),
    /** Move a chat, with its files, to another project, once its reply has finished. */
    move: (id: string, projectId: string) =>
      this.#request(NoContent, 'POST', `/v1/sessions/${id}/move`, { projectId }),
  };

  /** Chats by title and by what was said in them, across every project. */
  search = (q: string) => this.#request(z.array(SearchHit), 'GET', `/v1/search${query({ q })}`);

  projects = {
    list: () => this.#request(z.array(Project), 'GET', '/v1/projects'),
    create: (input: NewProject) => this.#request(Project, 'POST', '/v1/projects', input),
    update: (id: string, change: UpdateProject) =>
      this.#request(Project, 'PATCH', `/v1/projects/${id}`, change),
    /** Delete at once: its chats, folder, memory, jobs and snapshots. Added folders stay. */
    delete: (id: string) => this.#request(NoContent, 'DELETE', `/v1/projects/${id}`),
    duplicate: (id: string, name: string) =>
      this.#request(Project, 'POST', `/v1/projects/${id}/duplicate`, { name }),
    archive: (id: string) => this.#request(Project, 'POST', `/v1/projects/${id}/archive`),
    unarchive: (id: string) => this.#request(Project, 'POST', `/v1/projects/${id}/unarchive`),
    addFolder: (id: string, path: string) =>
      this.#request(Project, 'POST', `/v1/projects/${id}/folders`, { path }),
    removeFolder: (id: string, folderId: string) =>
      this.#request(Project, 'DELETE', `/v1/projects/${id}/folders/${folderId}`),
    /** Forget what agents learned in it. About you stays. */
    clearMemory: (id: string) => this.#request(NoContent, 'DELETE', `/v1/projects/${id}/memories`),
    files: (id: string, path = '') =>
      this.#request(z.array(ProjectEntry), 'GET', `/v1/projects/${id}/files${query({ path })}`),
    /** URL of a file's bytes, for previews and downloads (same-origin, cookie-authenticated). */
    contentUrl: (id: string, path: string) =>
      new URL(`/v1/projects/${id}/content${query({ path })}`, this.baseUrl).toString(),
    /** A file's absolute path on the engine's machine, for the Mac app to open it. */
    location: (id: string, path: string) =>
      this.#request(FileLocation, 'GET', `/v1/projects/${id}/location${query({ path })}`),
    /** Every chat's artifacts in the project, last changed first (TP-310). */
    artifacts: (id: string) =>
      this.#request(z.array(Artifact), 'GET', `/v1/projects/${id}/artifacts`),
    versionUrl: (id: string, versionId: string) =>
      new URL(`/v1/projects/${id}/versions/${versionId}`, this.baseUrl).toString(),
    /** An HTML artifact, running in a page of its own. */
    liveUrl: (id: string, versionId: string) =>
      new URL(`/v1/projects/${id}/versions/${versionId}/live`, this.baseUrl).toString(),
    remove: (id: string, path: string) =>
      this.#request(NoContent, 'DELETE', `/v1/projects/${id}/content${query({ path })}`),
    /** Run a command as the user. Output streams as events. */
    run: (id: string, command: string) =>
      this.#request(RunResult, 'POST', `/v1/projects/${id}/sandbox/run`, { command }),
  };

  /** Settings › Workspace. */
  workspace = {
    /** Where project folders are, the sandbox, and what snapshots use. */
    settings: () => this.#request(WorkspaceSettings, 'GET', '/v1/workspace-settings'),
    /** Open the projects folder in Finder, on the Mac the engine runs on. */
    showFolder: () => this.#request(NoContent, 'POST', '/v1/workspace-settings/show-folder'),
  };

  messages = {
    stop: (id: string) => this.#request(NoContent, 'POST', `/v1/messages/${id}/stop`),
    retry: (id: string) => this.#request(Message, 'POST', `/v1/messages/${id}/retry`),
  };

  memories = {
    /**
     * Newest first, or best match first with `q`. With `agentId`: its own plus shared ones; with
     * `projectId`: those learned in that project.
     */
    list: (filter: { agentId?: string; projectId?: string; q?: string; limit?: number } = {}) =>
      this.#request(z.array(Memory), 'GET', `/v1/memories${query(filter)}`),
    add: (input: NewMemory) => this.#request(Memory, 'POST', '/v1/memories', input),
    update: (id: string, change: UpdateMemory) =>
      this.#request(Memory, 'PATCH', `/v1/memories/${id}`, change),
    delete: (id: string) => this.#request(NoContent, 'DELETE', `/v1/memories/${id}`),
  };

  approvals = {
    list: (sessionId: string) =>
      this.#request(z.array(Approval), 'GET', `/v1/sessions/${sessionId}/approvals`),
    decide: (id: string, decision: DecideApproval) =>
      this.#request(Approval, 'POST', `/v1/approvals/${id}/decide`, decision),
  };

  connectors = {
    list: () => this.#request(z.array(Connector), 'GET', '/v1/connectors'),
    /** Check sign-ins in progress; poll this while the user signs in. */
    refresh: () => this.#request(z.array(Connector), 'POST', '/v1/connectors/refresh'),
    remove: (id: string) => this.#request(NoContent, 'DELETE', `/v1/connectors/${id}`),
    /** Name an account, so it can be told apart from the app's others. */
    update: (id: string, change: UpdateConnector) =>
      this.#request(Connector, 'PATCH', `/v1/connectors/${id}`, change),
    composio: () => this.#request(ComposioSetup, 'GET', '/v1/connectors/composio'),
    setComposioKey: (input: SetComposioKey) =>
      this.#request(NoContent, 'PUT', '/v1/connectors/composio/key', input),
    toolkits: (search?: string) =>
      this.#request(
        z.array(Toolkit),
        'GET',
        `/v1/connectors/composio/toolkits${query({ search })}`,
      ),
    /** The user's own auth configs to choose from before connecting; none if there is no choice. */
    authConfigs: (toolkit: string) =>
      this.#request(
        z.array(AuthConfig),
        'GET',
        `/v1/connectors/composio/toolkits/${encodeURIComponent(toolkit)}/auth-configs`,
      ),
    /** Start signing in: open the returned `redirectUrl` in the browser. */
    connect: (input: ConnectToolkit) =>
      this.#request(ConnectStarted, 'POST', '/v1/connectors/composio/connect', input),
    addMcpServer: (input: AddMcpServer) =>
      this.#request(Connector, 'POST', '/v1/connectors/mcp', input),
    /** Ready-made MCP servers from the tippi Registry. */
    registry: () => this.#request(RegistryList, 'GET', '/v1/connectors/registry'),
    /** Pending when the server wants a sign-in: open its `signInUrl` in the browser. */
    connectRegistry: (input: ConnectRegistry) =>
      this.#request(Connector, 'POST', '/v1/connectors/registry/connect', input),
    /** Sign in to an MCP server again, keeping the account. */
    signIn: (id: string) => this.#request(Connector, 'POST', `/v1/connectors/${id}/sign-in`),
    /** Use another key with an MCP server, keeping the account. */
    replaceKey: (id: string, input: ReplaceKey) =>
      this.#request(Connector, 'PUT', `/v1/connectors/${id}/key`, input),
  };

  scheduledJobs = {
    /** Finished jobs are left out unless `finished` is set; deleted ones always are. */
    list: (
      filter: { agentId?: string; sessionId?: string; projectId?: string; finished?: boolean } = {},
    ) =>
      this.#request(
        z.array(ScheduledJob),
        'GET',
        `/v1/scheduled-jobs${query({ ...filter, finished: filter.finished?.toString() })}`,
      ),
    get: (id: string) => this.#request(ScheduledJob, 'GET', `/v1/scheduled-jobs/${id}`),
    update: (id: string, change: UpdateScheduledJob) =>
      this.#request(ScheduledJob, 'PATCH', `/v1/scheduled-jobs/${id}`, change),
    /** Read "every Monday at 10am" with the job's agent, to show before saving. */
    interpret: (id: string, when: string) =>
      this.#request(InterpretedSchedule, 'POST', `/v1/scheduled-jobs/${id}/interpret`, { when }),
    run: (id: string) => this.#request(NoContent, 'POST', `/v1/scheduled-jobs/${id}/run`),
    pause: (id: string) => this.#request(NoContent, 'POST', `/v1/scheduled-jobs/${id}/pause`),
    /** Resume a paused job, or undo a delete. */
    resume: (id: string) => this.#request(NoContent, 'POST', `/v1/scheduled-jobs/${id}/resume`),
    remove: (id: string) => this.#request(NoContent, 'DELETE', `/v1/scheduled-jobs/${id}`),
  };

  team = {
    settings: () => this.#request(TeamSettings, 'GET', '/v1/team/settings'),
    setSettings: (settings: TeamSettings) =>
      this.#request(NoContent, 'PUT', '/v1/team/settings', settings),
  };

  permissions = {
    settings: () => this.#request(PermissionSettings, 'GET', '/v1/permissions/settings'),
    setSettings: (settings: PermissionSettings) =>
      this.#request(NoContent, 'PUT', '/v1/permissions/settings', settings),
  };

  preferences = {
    get: () => this.#request(AppPreferences, 'GET', '/v1/preferences'),
    update: (change: UpdateAppPreferences) =>
      this.#request(
        AppPreferences,
        'PATCH',
        '/v1/preferences',
        change,
        // One made as the page goes away still gets there. Browsers refuse bodies over 64 KB, and
        // a character is up to 3 bytes.
        JSON.stringify(change).length < 20_000,
      ),
  };

  notifications = {
    settings: () => this.#request(NotificationSettings, 'GET', '/v1/notifications/settings'),
    setSettings: (settings: NotificationSettings) =>
      this.#request(NoContent, 'PUT', '/v1/notifications/settings', settings),
    /** Those of the phone that asks. Only a phone has them. */
    phoneSettings: () =>
      this.#request(PhoneNotifications, 'GET', '/v1/notifications/phone/settings'),
    setPhoneSettings: (settings: PhoneNotificationSettings) =>
      this.#request(NoContent, 'PUT', '/v1/notifications/phone/settings', settings),
  };

  updates = {
    status: () => this.#request(UpdateStatus, 'GET', '/v1/updates'),
    setSettings: (settings: UpdateSettings) =>
      this.#request(NoContent, 'PUT', '/v1/updates/settings', settings),
    /** Starts a check, or a Try again; progress arrives as `updates` events. */
    check: () => this.#request(NoContent, 'POST', '/v1/updates/check'),
    install: () => this.#request(NoContent, 'POST', '/v1/updates/install'),
    dismiss: () => this.#request(NoContent, 'POST', '/v1/updates/dismiss'),
  };

  /** The agents' browser (TP-301). Progress and changes arrive as `browser*` events. */
  browser = {
    setup: () => this.#request(ChromeSetup, 'GET', '/v1/browser/setup'),
    /** Starts the Chrome download, or a Retry. */
    download: () => this.#request(NoContent, 'POST', '/v1/browser/setup/download'),
    cancel: () => this.#request(NoContent, 'POST', '/v1/browser/setup/cancel'),
    state: (projectId: string) =>
      this.#request(BrowserState, 'GET', `/v1/projects/${projectId}/browser`),
    stop: (projectId: string) =>
      this.#request(NoContent, 'POST', `/v1/projects/${projectId}/browser/stop`),
    popOut: (projectId: string) =>
      this.#request(NoContent, 'POST', `/v1/projects/${projectId}/browser/pop-out`),
    bringBack: (projectId: string) =>
      this.#request(NoContent, 'POST', `/v1/projects/${projectId}/browser/bring-back`),
    closeTab: (sessionId: string, tabId: string) =>
      this.#request(NoContent, 'DELETE', `/v1/sessions/${sessionId}/browser/tabs/${tabId}`),
  };

  /** Paired phones and the relay (RLY-5, RLY-9). What happens next arrives as `phones` events. */
  phones = {
    status: () => this.#request(PhonesStatus, 'GET', '/v1/phones'),
    /** New codes to show. The ones before stop working. */
    showCodes: (show: ShowCodes) => this.#request(PairingCodes, 'POST', '/v1/phones/codes', show),
    /** Ends the codes, and a pairing still under way. Gets through even as the page closes. */
    hideCodes: () => this.#request(NoContent, 'DELETE', '/v1/phones/codes', undefined, true),
    unpair: (id: string) => this.#request(NoContent, 'DELETE', `/v1/phones/${id}`),
    /** Every phone has to pair again on the new relay. */
    setRelay: (url: string) => this.#request(NoContent, 'PUT', '/v1/phones/relay', { url }),
  };

  async #request<T extends z.ZodType>(
    schema: T,
    method: Method,
    path: string,
    body?: unknown,
    keepalive = false,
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
      keepalive,
    });
    const text = await response.text();
    const json: unknown = text ? JSON.parse(text) : undefined;
    if (!response.ok) {
      const error = ErrorBody.safeParse(json);
      const message =
        (error.success && (error.data.error ?? error.data.message)) ||
        response.statusText ||
        // A phone's link has no words for a status.
        (response.status === 413 ? 'It is too large' : `The request failed (${response.status})`);
      throw new TippiApiError(response.status, message);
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
