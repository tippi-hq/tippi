import type { JournalEntry, Stage, Usage } from '@tippi/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import { appendEntry } from './journal.js';
import type { StepGate } from './step-gate.js';
import type { NewTask, StoredTask, TaskStore } from './task-store.js';

/** Stop the task and ask its owner. The message is shown to the user. */
export class EscalationError extends Error {
  /** True when something failed, rather than the task needing an answer to go on. */
  readonly failure: boolean;

  constructor(question: string, options: { failure?: boolean } = {}) {
    super(question);
    this.name = 'EscalationError';
    this.failure = options.failure ?? false;
  }
}

/** Park the stage until the user decides this approval; on waking the stage runs again. */
export class ApprovalWait extends Error {
  constructor(readonly approvalId: string) {
    super('Waiting for approval');
    this.name = 'ApprovalWait';
  }
}

export interface EffectSpec<T> {
  /** Unique within the task's stage, e.g. `send:reply`. Done at most once per task. */
  key: string;
  /** Action type, e.g. `email.send`, used for approvals. */
  kind: string;
  /** What is about to happen, recorded before it happens. IDs and parameters, no secrets. */
  intent: unknown;
  schema: z.ZodType<T>;
  perform(idempotencyKey: string): Promise<T>;
  /**
   * After a crash between intent and result: ask the outside system whether it happened.
   * Return the result if it did, undefined if it did not. Without this, the task escalates.
   */
  verify?(idempotencyKey: string): Promise<T | undefined>;
}

export type ChildSpec = Omit<NewTask, 'tenantId' | 'parent' | 'trigger' | 'owner'>;

export interface StageContext {
  readonly task: StoredTask;
  /** Which run of the stage this is: steps are recorded per pass. */
  readonly pass: number;
  readonly signal: AbortSignal;
  readonly journal: readonly JournalEntry[];
  /** Run `fn` once per stage pass. After a crash the committed result is returned instead. */
  step<T>(key: string, schema: z.ZodType<T>, fn: () => Promise<T>): Promise<T>;
  /** Perform an external effect at most once per task, recording intent before and result after. */
  effect<T>(spec: EffectSpec<T>): Promise<T>;
  /** Record what was done and why, in the task's journal (TASK-8). */
  note(text: string): Promise<void>;
  addUsage(usage: Partial<Usage>): void;
  /** Create a child task once per key; its scope never exceeds this task's. */
  spawnChild(key: string, spec: ChildSpec): Promise<string>;
}

export interface StageContextDeps {
  db: Db;
  clock: Clock;
  tasks: TaskStore;
  /** Steps and effects wait here while an update restarts the engine. */
  gate: StepGate;
}

/** The latest result a step recorded under `key` in any pass of `stage`. */
export function recordedStep<T>(
  journal: readonly JournalEntry[],
  stage: Stage,
  key: string,
  schema: z.ZodType<T>,
): T | undefined {
  const pattern = new RegExp(`^${stage}#\\d+:${key}$`);
  const entry = [...journal]
    .reverse()
    .find((each) => each.kind === 'step' && pattern.test(StepEntry.parse(each.data).key));
  return entry ? schema.parse(StepEntry.parse(entry.data).result) : undefined;
}

/** Builds the context for one run of one stage. Each step commits in its own transaction. */
export function createStageContext(
  deps: StageContextDeps,
  task: StoredTask,
  stage: Stage,
  pass: number,
  journal: readonly JournalEntry[],
  signal: AbortSignal,
  usage: { add(partial: Partial<Usage>): void },
): StageContext {
  const prefix = `${stage}#${pass}:`;
  const recorded = new Map<string, unknown>();
  for (const entry of journal) {
    if (entry.kind !== 'step') continue;
    const data = StepEntry.parse(entry.data);
    recorded.set(data.key, data.result);
  }

  const append = (tx: Tx, kind: string, data: unknown) =>
    appendEntry(tx, task.tenantId, task.id, { kind, stage, data }, deps.clock.now());

  const step = async <T>(key: string, schema: z.ZodType<T>, fn: () => Promise<T>) => {
    const fullKey = prefix + key;
    if (recorded.has(fullKey)) {
      return schema.parse(recorded.get(fullKey));
    }
    signal.throwIfAborted();
    const result = await deps.gate.pass(signal, async () => {
      const value = await fn();
      await transaction(deps.db, (tx) => append(tx, 'step', { key: fullKey, result: value }));
      return value;
    });
    recorded.set(fullKey, result);
    return result;
  };

  const effect = async <T>(spec: EffectSpec<T>): Promise<T> => {
    // Not scoped to the pass: an effect that happened stays done even when the stage re-runs.
    // A deliberate second effect needs its own key.
    const idempotencyKey = `${task.id}:${stage}:${spec.key}`;
    const existing = await deps.db.kysely
      .selectFrom('side_effects')
      .selectAll()
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirst();
    if (existing?.status === 'succeeded' && existing.result !== null) {
      return parseJson(spec.schema, existing.result, 'side_effects.result');
    }
    if (existing) {
      // Intent recorded, result missing: the engine died mid-effect. Never guess.
      const verified = spec.verify ? await spec.verify(idempotencyKey) : undefined;
      if (verified !== undefined) {
        await recordResult(deps, idempotencyKey, 'succeeded', verified);
        return verified;
      }
      if (!spec.verify) {
        await recordResult(deps, idempotencyKey, 'unknown', null);
        throw new EscalationError(
          `Not sure whether "${spec.kind}" happened before a restart. Please check and confirm.`,
        );
      }
    } else {
      signal.throwIfAborted();
      const now = deps.clock.now();
      await transaction(deps.db, async (tx) => {
        await tx.db
          .insertInto('side_effects')
          .values({
            id: newId(),
            tenant_id: task.tenantId,
            task_id: task.id,
            idempotency_key: idempotencyKey,
            kind: spec.kind,
            intent: JSON.stringify(spec.intent),
            status: 'intended',
            result: null,
            created_at: now,
            updated_at: now,
          })
          .execute();
        await append(tx, 'effect.intent', { key: idempotencyKey, kind: spec.kind });
      });
    }
    const result = await spec.perform(idempotencyKey);
    await recordResult(deps, idempotencyKey, 'succeeded', result);
    return result;
  };

  return {
    task,
    pass,
    signal,
    journal,
    step,

    effect<T>(spec: EffectSpec<T>): Promise<T> {
      // From intent to result in one pass, so an update never restarts between them.
      return deps.gate.pass(signal, () => effect(spec));
    },

    async note(text: string) {
      await transaction(deps.db, (tx) => append(tx, 'note', { text }));
    },

    addUsage: usage.add,

    // Creating the child and recording the step share a transaction, so a crash can't duplicate it.
    async spawnChild(key, spec) {
      const fullKey = `${prefix}spawn:${key}`;
      if (recorded.has(fullKey)) return z.string().parse(recorded.get(fullKey));
      signal.throwIfAborted();
      const childId = await transaction(deps.db, async (tx) => {
        const child = await deps.tasks.create(tx, {
          ...spec,
          tenantId: task.tenantId,
          parent: task,
          trigger: { kind: spec.delegated ? 'agent' : 'self', ref: task.id },
          owner: task.owner,
        });
        await append(tx, 'step', { key: fullKey, result: child.id });
        return child.id;
      });
      recorded.set(fullKey, childId);
      return childId;
    },
  };
}

export const StepEntry = z.object({ key: z.string(), result: z.unknown() });

async function recordResult(
  deps: StageContextDeps,
  idempotencyKey: string,
  status: 'succeeded' | 'unknown',
  result: unknown,
) {
  await deps.db.kysely
    .updateTable('side_effects')
    .set({
      status,
      result: result === null ? null : JSON.stringify(result),
      updated_at: deps.clock.now(),
    })
    .where('idempotency_key', '=', idempotencyKey)
    .execute();
}
