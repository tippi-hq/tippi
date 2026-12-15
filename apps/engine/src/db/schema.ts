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
  schedules: ScheduleRow;
  rate_buckets: RateBucketRow;
  settings: SettingRow;
  workspaces: WorkspaceRow;
  agents: AgentRow;
  sessions: SessionRow;
  messages: MessageRow;
  secrets: SecretRow;
  model_sources: ModelSourceRow;
  model_aliases: ModelAliasRow;
  usage_records: UsageRecordRow;
  artifact_versions: ArtifactVersionRow;
  inbox_items: InboxItemRow;
  memories: MemoryRow;
  memory_vectors: MemoryVectorRow;
  goals: GoalRow;
  announcements: AnnouncementRow;
  connectors: ConnectorRow;
  playbooks: PlaybookRow;
  playbook_runs: PlaybookRunRow;
}

export interface ArtifactVersionRow {
  id: string;
  tenant_id: string;
  workspace_id: string;
  /** Path in the workspace, under `artifacts/`. */
  path: string;
  version: number;
  size: number;
  sha256: string;
  task_id: string | null;
  created_at: number;
}

export interface WorkspaceRow {
  id: string;
  tenant_id: string;
  name: string;
  created_at: number;
  updated_at: number;
}

export interface AgentRow {
  id: string;
  tenant_id: string;
  workspace_id: string;
  role_id: string | null;
  role_version: string | null;
  name: string;
  job_description: string;
  /** JSON: connectors and tools the agent may use. */
  access: string;
  /** JSON: proactivity ladder level per action type. */
  authority: string;
  manager: string;
  /** JSON budget applied to each of the agent's root tasks. */
  budget: string;
  /** JSON cap per calendar month across all the agent's tasks. */
  monthly_limit: string;
  /** Model alias, never a provider model ID. */
  model: string;
  fallback_model: string | null;
  status: string;
  /** End of shadow mode (PRO-2): until then nothing external executes. */
  shadow_until: number | null;
  created_at: number;
  updated_at: number;
}

export interface SessionRow {
  id: string;
  tenant_id: string;
  workspace_id: string;
  agent_id: string;
  title: string;
  created_at: number;
  updated_at: number;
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
  /** JSON: tool activity shown alongside the text. */
  parts: string;
  /** JSON: attached files, by workspace path. */
  attachments: string;
  status: string;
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

export interface ModelAliasRow {
  tenant_id: string;
  alias: string;
  source_id: string;
  model_id: string;
  updated_at: number;
}

export interface UsageRecordRow {
  id: string;
  tenant_id: string;
  agent_id: string | null;
  task_id: string | null;
  alias: string;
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
  workspace_id: string | null;
  session_id: string | null;
  parent_id: string | null;
  root_id: string;
  /** Which handlers run the task: chat, playbook, watch… */
  kind: string;
  /** Small references the handlers need (message id, playbook id), as JSON. */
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

export interface ScheduleRow {
  id: string;
  tenant_id: string;
  agent_id: string | null;
  name: string;
  cron: string;
  time_zone: string;
  next_run_at: number;
  /** What each run creates, as JSON. */
  target: string;
  enabled: number;
  last_run_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface RateBucketRow {
  key: string;
  tokens: number;
  capacity: number;
  refill_per_second: number;
  updated_at: number;
}

export interface InboxItemRow {
  id: string;
  tenant_id: string;
  agent_id: string | null;
  task_id: string | null;
  kind: string;
  title: string;
  body: string;
  why: string;
  /** JSON array of evidence. */
  evidence: string;
  /** JSON proposed action, for approvals. */
  action: string | null;
  /** Identifies the action within its task, so a replayed turn asks only once. */
  action_key: string | null;
  /** What the item is about: a proposed goal's ID, or a finding's dedupe key. */
  ref: string | null;
  status: string;
  urgent: number;
  note: string | null;
  created_at: number;
  decided_at: number | null;
}

export interface GoalRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  text: string;
  /** proposed | active | retired */
  status: string;
  created_at: number;
  updated_at: number;
}

export interface PlaybookRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  title: string;
  /** Markdown; its numbered list items are the steps. */
  document: string;
  /** JSON array of triggers. */
  triggers: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export interface AnnouncementRow {
  id: string;
  tenant_id: string;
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

export interface PlaybookRunRow {
  /** The run's task. */
  task_id: string;
  tenant_id: string;
  playbook_id: string;
  /** Title and document as they were when the run started. */
  title: string;
  document: string;
  /** JSON connector event that started the run, if one did. */
  event: string | null;
  /** Output of the steps finished so far. */
  output: string | null;
  created_at: number;
  updated_at: number;
}
