/**
 * Row types for the engine database. The same schema runs on SQLite and Postgres:
 * IDs are ULID text, timestamps are epoch-millisecond bigints, JSON is stored as text
 * and validated with Zod when read.
 */
export interface Database {
  tasks: TaskRow;
  task_events: TaskEventRow;
  side_effects: SideEffectRow;
  jobs: JobRow;
  dead_jobs: DeadJobRow;
  rate_buckets: RateBucketRow;
  settings: SettingRow;
  projects: ProjectRow;
  project_agents: ProjectAgentRow;
  project_connectors: ProjectConnectorRow;
  project_folders: ProjectFolderRow;
  agents: AgentRow;
  sessions: SessionRow;
  messages: MessageRow;
  secrets: SecretRow;
  model_sources: ModelSourceRow;
  usage_records: UsageRecordRow;
  artifact_versions: ArtifactVersionRow;
  approvals: ApprovalRow;
  chat_permissions: ChatPermissionRow;
  project_permissions: ProjectPermissionRow;
  memories: MemoryRow;
  memory_vectors: MemoryVectorRow;
  announcements: AnnouncementRow;
  connectors: ConnectorRow;
  scheduled_jobs: ScheduledJobRow;
  phones: PhoneRow;
}

export interface ArtifactVersionRow {
  id: string;
  tenant_id: string;
  project_id: string;
  /** The chat it belongs to; null for one left in the old project-level `artifacts/`. */
  session_id: string | null;
  /** The artifact, by its first version's path in the project. */
  path: string;
  /** Where this version is on disk, by its path in the project. */
  file: string;
  version: number;
  size: number;
  sha256: string;
  task_id: string | null;
  created_at: number;
}

export interface ProjectRow {
  id: string;
  tenant_id: string;
  name: string;
  icon: string;
  /** What every agent in the project is told; an agent's own job description wins. */
  instructions: string;
  /** JSON: the model chain for agents that name none. */
  models: string;
  /** 1 for the project new chats start in until another is picked: it can't be deleted. */
  is_default: number;
  archived_at: number | null;
  /** 1 to archive chats left without activity for `auto_archive_days`. */
  auto_archive: number;
  auto_archive_days: number;
  /** When the project was last unarchived: its chats count their days from then too. */
  unarchived_at: number | null;
  created_at: number;
  updated_at: number;
}

/** An agent switched on in a project. */
export interface ProjectAgentRow {
  tenant_id: string;
  project_id: string;
  agent_id: string;
  created_at: number;
}

/** A connector account switched on in a project. */
export interface ProjectConnectorRow {
  tenant_id: string;
  project_id: string;
  connector_id: string;
  created_at: number;
}

/** A folder on this machine, outside ~/tippi, that the project's agents may work in. */
export interface ProjectFolderRow {
  id: string;
  tenant_id: string;
  project_id: string;
  /** Absolute and real: no symbolic link in it. */
  path: string;
  created_at: number;
}

export interface AgentRow {
  id: string;
  tenant_id: string;
  role_id: string | null;
  role_version: string | null;
  name: string;
  job_description: string;
  /** JSON: connectors and tools the agent may use. */
  access: string;
  manager: string;
  /** JSON: the primary model, then up to two backups, each a source and a model ID. */
  models: string;
  /** `auto`, `manual`, or null for the app-wide default. */
  permission_mode: string | null;
  status: string;
  created_at: number;
  updated_at: number;
}

export interface SessionRow {
  id: string;
  tenant_id: string;
  project_id: string;
  agent_id: string;
  title: string;
  created_at: number;
  updated_at: number;
  /** The `updated_at` the user last saw: the chat is unread while it is older. */
  seen_at: number;
  /** `auto`, `manual`, or null for its agent's mode. */
  permission_mode: string | null;
  /** When the chat was archived, by the user or by auto-archive; null while it is listed. */
  archived_at: number | null;
  /** When the chat was last unarchived or unpinned: auto-archive counts its days from then too. */
  unarchived_at: number | null;
  /** When the user pinned the chat; null while it isn't pinned. Never set on an archived one. */
  pinned_at: number | null;
  /** The change of agent waiting for the reply under way, as `PendingAssignment` JSON. */
  pending_assignment: string | null;
}

export interface MessageRow {
  id: string;
  tenant_id: string;
  session_id: string;
  author: string;
  agent_id: string | null;
  task_id: string | null;
  /** For agent replies: the user message being answered. */
  reply_to: string | null;
  content: string;
  /** JSON: job cards and run headers; tool steps in replies written before `steps`. */
  parts: string;
  /** JSON: the reply's steps, in order with its text. */
  steps: string;
  /** JSON: attached files, by project path. */
  attachments: string;
  status: string;
  /** What the app that sent it called it, if it said. */
  send_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface SecretRow {
  id: string;
  tenant_id: string;
  /** AES-256-GCM, keyed by a master key held in the OS keychain. */
  ciphertext: string;
  created_at: number;
  updated_at: number;
}

export interface ModelSourceRow {
  id: string;
  tenant_id: string;
  kind: string;
  name: string;
  base_url: string | null;
  secret_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface UsageRecordRow {
  id: string;
  tenant_id: string;
  agent_id: string | null;
  task_id: string | null;
  model_id: string;
  input_tokens: number;
  output_tokens: number;
  cost_micros: number;
  created_at: number;
}

export interface MemoryRow {
  id: string;
  tenant_id: string;
  /** Null: shared by every agent of the tenant. */
  agent_id: string | null;
  /** Null for preferences, which are about the user wherever they work. */
  project_id: string | null;
  kind: string;
  subject: string | null;
  content: string;
  /** JSON: the task that saved it, or that the user wrote or edited it. */
  source: string;
  created_at: number;
  updated_at: number;
}

/**
 * A memory's embedding, tagged with its model so vectors can be rebuilt. The `embedding`
 * column is database-specific (a blob or a pgvector) and is only touched in memory/search-sql.ts.
 */
export interface MemoryVectorRow {
  memory_id: string;
  model: string;
  created_at: number;
}

export interface SettingRow {
  tenant_id: string;
  key: string;
  /** JSON. */
  value: string;
  updated_at: number;
}

export interface TaskRow {
  id: string;
  tenant_id: string;
  agent_id: string | null;
  project_id: string | null;
  session_id: string | null;
  parent_id: string | null;
  root_id: string;
  /** Which handlers run the task: chat or agent.request. */
  kind: string;
  /** Small references the handlers need (message id, request text), as JSON. */
  input: string;
  goal: string;
  done_when: string;
  trigger: string;
  owner: string;
  scope: string;
  budget: string;
  usage: string;
  expires_at: number | null;
  state: string;
  stage: string;
  waiting_for: string | null;
  /** Backward jumps per stage, as JSON: escalate after 3 to the same stage. */
  bounces: string;
  /** Short outcome summary, as JSON. */
  result: string | null;
  paused_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface TaskEventRow {
  id: string;
  tenant_id: string;
  task_id: string;
  seq: number;
  kind: string;
  stage: string;
  data: string;
  created_at: number;
}

export interface SideEffectRow {
  id: string;
  tenant_id: string;
  task_id: string;
  idempotency_key: string;
  kind: string;
  intent: string;
  status: string;
  result: string | null;
  created_at: number;
  updated_at: number;
}

export interface JobRow {
  id: string;
  tenant_id: string;
  agent_id: string | null;
  task_id: string | null;
  lane: string;
  kind: string;
  priority: number;
  run_at: number;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_until: number | null;
  dedupe_key: string | null;
  payload: string;
  created_at: number;
}

export interface DeadJobRow extends JobRow {
  error: string;
  died_at: number;
}

export interface RateBucketRow {
  key: string;
  tokens: number;
  capacity: number;
  refill_per_second: number;
  updated_at: number;
}

export interface ApprovalRow {
  id: string;
  tenant_id: string;
  session_id: string;
  task_id: string;
  agent_id: string;
  /** Identifies the action within its task, so a replayed turn asks only once. */
  action_key: string;
  /** JSON: tool, action type, label, input and what an answer covers. */
  action: string;
  status: string;
  /** `chat` or `project`: where the user's Always holds. Null for a Deny or a one-time answer. */
  always_in: string | null;
  created_at: number;
  decided_at: number | null;
}

/** An answer that holds for the rest of a chat: one tool, or one command name. */
export interface ChatPermissionRow {
  id: string;
  tenant_id: string;
  session_id: string;
  scope_key: string;
  label: string;
  /** `allow` or `deny`. */
  decision: string;
  created_at: number;
}

/** An Allow that holds for a whole project: irreversible browser actions on one site. */
export interface ProjectPermissionRow {
  id: string;
  tenant_id: string;
  project_id: string;
  scope_key: string;
  label: string;
  created_at: number;
}

export interface AnnouncementRow {
  id: string;
  tenant_id: string;
  /** Only agents working in this project hear it. */
  project_id: string | null;
  agent_id: string;
  text: string;
  created_at: number;
}

export interface ConnectorRow {
  id: string;
  tenant_id: string;
  kind: string;
  /** What agents' `access.connectors` lists: the toolkit slug, or `mcp:<id>`. */
  key: string;
  name: string;
  /** Tells accounts of one app apart, e.g. "work". */
  label: string;
  status: string;
  /** JSON: the Composio account, or how to reach the MCP server. Never secret values. */
  config: string;
  /** Vault entry with the MCP server's header or environment values. */
  secret_id: string | null;
  /** JSON: the tools it declares, as the user granted them (CON-4). */
  permissions: string;
  created_at: number;
  updated_at: number;
}

export interface ScheduledJobRow {
  id: string;
  tenant_id: string;
  project_id: string;
  /** The agent that does the work. */
  agent_id: string;
  /** The chat it was set up in; every run posts there. */
  session_id: string;
  /** The agent that set it up, or null when the user asked for it. */
  created_by: string | null;
  source_key: string | null;
  name: string;
  instruction: string;
  /** JSON: once at a moment, or a cron pattern. */
  rule: string;
  /** Pinned IANA zone, or null to follow the machine's zone. */
  time_zone: string | null;
  if_missed: string;
  status: string;
  /** JSON: the scope of the task that set it up; runs never get more. Null when the user set it. */
  scope_cap: string | null;
  next_run_at: number | null;
  /** JSON: the latest run's message, due time and outcome. */
  last_run: string | null;
  /** The latest run's task, to tell whether a run is still going. */
  run_task_id: string | null;
  /** The status a deleted job had, which Undo restores. */
  deleted_from: string | null;
  /** The tool call that last ran it by hand, so a replayed call does not run it twice. */
  run_now_key: string | null;
  /** 1 when archiving its project paused it, so unarchiving resumes it. */
  paused_by_archive: number;
  created_at: number;
  updated_at: number;
}

export interface PhoneRow {
  tenant_id: string;
  /** The ID the relay knows it by: the fingerprint of its key. */
  device_id: string;
  /** What it calls itself, once it has said so. */
  name: string | null;
  /** Vault entry with the secret shared with it. */
  secret_id: string;
  /** Vault entry with the key that wakes it. Null until its user allows notifications. */
  wake_secret_id: string | null;
  /** What it wants to be told, as JSON. Null: everything. */
  notify: string | null;
  created_at: number;
  updated_at: number;
}
