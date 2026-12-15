import type { Stage, WaitReason } from '@dotkin/protocol';

const ORDER: readonly Stage[] = ['frame', 'work', 'check', 'release'];

/** Backward jumps after which the task stops and asks its owner. */
export const MAX_BOUNCES = 3;

/** What a stage handler decided. Every outcome carries a one-line note of what and why (TASK-8). */
export type StageOutcome =
  | { kind: 'advance'; note: string }
  | { kind: 'back'; to: Stage; reason: string }
  | { kind: 'wait'; reason: WaitReason; note: string }
  | { kind: 'done'; result: unknown; note: string }
  | { kind: 'fail'; reason: string };

export type Bounces = Partial<Record<Stage, number>>;

export type Transition =
  | { kind: 'continue'; stage: Stage }
  | { kind: 'wait'; reason: WaitReason }
  | { kind: 'done'; result: unknown }
  | { kind: 'fail'; reason: string }
  | { kind: 'escalate'; question: string };

/** Pure: where a task goes next, given its stage, its bounce counts and the stage's outcome. */
export function transition(
  stage: Stage,
  bounces: Bounces,
  outcome: StageOutcome,
): { transition: Transition; bounces: Bounces } {
  switch (outcome.kind) {
    case 'advance': {
      const next = ORDER[ORDER.indexOf(stage) + 1];
      return {
        transition: next ? { kind: 'continue', stage: next } : { kind: 'done', result: null },
        bounces,
      };
    }
    case 'back': {
      if (ORDER.indexOf(outcome.to) > ORDER.indexOf(stage)) {
        return {
          transition: {
            kind: 'fail',
            reason: `cannot jump forward from ${stage} to ${outcome.to}`,
          },
          bounces,
        };
      }
      const count = (bounces[outcome.to] ?? 0) + 1;
      const updated = { ...bounces, [outcome.to]: count };
      if (count >= MAX_BOUNCES) {
        return {
          transition: {
            kind: 'escalate',
            question: `Jumped back to ${outcome.to} ${count} times. Last reason: ${outcome.reason}`,
          },
          bounces: updated,
        };
      }
      return { transition: { kind: 'continue', stage: outcome.to }, bounces: updated };
    }
    case 'wait':
      return { transition: { kind: 'wait', reason: outcome.reason }, bounces };
    case 'done':
      // Check and Release are never skipped: only Release may finish a task.
      if (stage !== 'release') {
        return {
          transition: { kind: 'fail', reason: `finished from ${stage}; only release may finish` },
          bounces,
        };
      }
      return { transition: { kind: 'done', result: outcome.result }, bounces };
    case 'fail':
      return { transition: { kind: 'fail', reason: outcome.reason }, bounces };
  }
}

/** A waiting task resumes where it stopped, except that a release re-runs Check: data may be stale. */
export function stageAfterWake(stage: Stage): Stage {
  return stage === 'release' ? 'check' : stage;
}
