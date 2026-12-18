import { z } from 'zod';
import { parseJson } from '../db/json.js';
import type { JobRow } from '../db/schema.js';

export const LANES = ['llm', 'sandbox', 'connector', 'system'] as const;
export type Lane = (typeof LANES)[number];

export const JobKind = z.enum(['step', 'wake', 'cron', 'retry', 'maintenance']);
export type JobKind = z.infer<typeof JobKind>;

/** Payloads are small references only, never content. */
export const JobPayload = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
export type JobPayload = z.infer<typeof JobPayload>;

export interface LaneConfig {
  leaseMs: number;
  maxAttempts: number;
  concurrency: number;
}

export const DEFAULT_LANES: Record<Lane, LaneConfig> = {
  // High because a CLI agent's run holds its slot while it waits for an approval (TP-254).
  llm: { leaseMs: 60_000, maxAttempts: 5, concurrency: 32 },
  sandbox: { leaseMs: 300_000, maxAttempts: 3, concurrency: 2 },
  connector: { leaseMs: 60_000, maxAttempts: 5, concurrency: 8 },
  system: { leaseMs: 60_000, maxAttempts: 3, concurrency: 2 },
};

export interface NewJob {
  tenantId: string;
  lane: Lane;
  kind: JobKind;
  agentId?: string | null;
  taskId?: string | null;
  priority?: number;
  runAt?: number;
  maxAttempts?: number;
  dedupeKey?: string | null;
  payload?: JobPayload;
}

export interface Job {
  id: string;
  tenantId: string;
  agentId: string | null;
  taskId: string | null;
  lane: Lane;
  kind: JobKind;
  priority: number;
  runAt: number;
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  dedupeKey: string | null;
  payload: JobPayload;
}

const LaneSchema = z.enum(LANES);

export function jobFromRow(row: JobRow): Job {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    agentId: row.agent_id,
    taskId: row.task_id,
    lane: LaneSchema.parse(row.lane),
    kind: JobKind.parse(row.kind),
    priority: row.priority,
    runAt: Number(row.run_at),
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until === null ? null : Number(row.lease_until),
    dedupeKey: row.dedupe_key,
    payload: parseJson(JobPayload, row.payload, 'jobs.payload'),
  };
}

/** Thrown by a job handler when the failure is transient (429, 5xx, timeout). */
export class RetryableError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RetryableError';
  }
}

/** Exponential backoff with full jitter, honouring a server's Retry-After when given. */
export function backoffMs(attempts: number, random: number, retryAfterMs?: number): number {
  const base = 1000;
  const cap = 5 * 60_000;
  const exponential = Math.min(cap, base * 2 ** Math.max(0, attempts - 1));
  const jittered = Math.round(exponential / 2 + (exponential / 2) * random);
  return Math.max(jittered, retryAfterMs ?? 0);
}
