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
