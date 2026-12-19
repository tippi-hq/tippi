import { createHash } from 'node:crypto';
import type { Approval } from '@tippi/protocol';
import { z } from 'zod';
import type { Approvals } from '../chat/approvals.js';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import { type ChatPermission, listAnswers, lockChat } from '../permissions/chat-permissions.js';
import { ToolOutput } from '../tools/run-tool.js';
import { coverage, type EngineTool, type ToolContext } from '../tools/tool.js';
import { ApprovalWait, type StageContext } from './stage-context.js';

export interface ReleaseDeps {
  db: Db;
  approvals: Approvals;
}

/** Decides whether one gated call runs now, waits for the user, or is refused. */
export type ReleaseFn = (
  tool: EngineTool,
  input: Record<string, unknown>,
  label: string,
  context: ToolContext,
  /** The agent flagged the call to ask the user first. */
  askFirst: boolean,
) => Promise<ToolOutput>;

/**
 * How the gate waits for the user. `park` stops the stage (`ApprovalWait`) so the task sleeps and
 * replays its journal on waking. `hold` keeps the call open, for CLI agents that can't be paused:
 * `onHold` runs as it starts waiting, `onWaited` once it stops however that ended, and `onDecided`
 * before it answers a call the user decided.
 */
export type ReleaseWait =
  | { kind: 'park' }
  | {
      kind: 'hold';
      onHold(approvalId: string): Promise<void>;
      onWaited(approvalId: string): Promise<void>;
      onDecided(): Promise<void>;
    };

/** Same tool and input in the same task: the same action, asked about once. */
export function actionKey(tool: string, input: unknown): string {
  return createHash('sha256')
    .update(`${tool}\n${JSON.stringify(input)}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * The release gate (SAFE-2). A call the user said no to earlier in the chat is refused. One the
 * agent flagged `ask_first`, or in Manual an external action, is asked about in the chat unless
 * the user already allowed what it covers there. Everything else runs now. An action asked about
 * runs once it is approved, and the agent gets its result.
 */
export function releaseGate(
  deps: ReleaseDeps,
  stage: StageContext,
  agentId: string,
  wait: ReleaseWait,
): ReleaseFn {
  const { task } = stage;
  return async (tool, input, label, context, askFirst) => {
    const sessionId = task.sessionId;
    const key = actionKey(tool.name, input);
    // Asked already in this task (before a replay or restart): its answer stands. Sandbox work
    // that was carried out is done, though: the same call again is new work.
    let approval = await deps.approvals.forAction(task.tenantId, task.id, key);
    if (approval?.status === 'done' && !tool.external) approval = undefined;
    if (!approval) {
      // A call asked about once, such as lifting a refusal, asks every time and covers nothing else.
      const once = tool.askFirst?.once === true;
      const covers = once ? [] : coverage(tool, input);
      const refusedBy = tool.askFirst?.refusedBy?.(input) ?? [];
      const manual = (task.scope.mode ?? 'manual') === 'manual';
      const mustAsk = askFirst || (manual && tool.external !== undefined);
      const judge = (answers: ChatPermission[]): Verdict => {
        if (once) return 'ask';
        const byKey = new Map(answers.map((answer) => [answer.key, answer]));
        const refused = [...covers.map((scope) => scope.key), ...refusedBy]
          .map((each) => byKey.get(each))
          .find((each) => each?.answer === 'deny');
        if (refused) return { refused: refused.label };
        const allowed = covers.every((scope) => byKey.get(scope.key)?.answer === 'allow');
        return !mustAsk || allowed ? 'run' : 'ask';
      };
      let verdict = judge(
        sessionId ? await listAnswers(deps.db.kysely, task.tenantId, sessionId) : [],
      );
      if (verdict === 'ask' && !sessionId) {
        return note('Nobody is here to approve that. Describe what you would do instead.');
      }
      if (verdict === 'ask' && sessionId) {
        const asked = (await tool.askFirst?.describe?.(input, context)) ?? label;
        approval = await transaction(deps.db, async (tx) => {
          // Judged again with the chat held, in case an answer landed meanwhile.
          await lockChat(deps.db, tx, task.tenantId, sessionId);
          verdict = judge(await listAnswers(tx.db, task.tenantId, sessionId));
          if (verdict !== 'ask') return undefined;
          return deps.approvals.add(tx, {
            tenantId: task.tenantId,
            sessionId,
            taskId: task.id,
            agentId,
            actionKey: key,
            action: {
              tool: tool.name,
              actionType: tool.external?.actionType ?? tool.name,
              label: asked,
              input,
              covers,
              refusedBy,
              once,
            },
          });
        });
      }
      if (verdict !== 'ask' && verdict !== 'run') {
        return {
          ok: false,
          error: `Not done: the user said no to ${verdict.refused} in this chat. Find another way, or ask them.`,
        };
      }
      if (!approval) {
        return carryOut(stage, tool, input, context, tool.external ? effectKey(key) : undefined);
      }
    }
    if (approval.status === 'pending') {
      if (wait.kind === 'park') throw new ApprovalWait(approval.id);
      const { id } = approval;
      try {
        await wait.onHold(id);
        approval = await held(deps, stage, approval, context);
      } finally {
        await wait.onWaited(id);
      }
      // Expired as the run ended, nobody is left to carry on; an agent that hung up carries on.
      if (approval.status !== 'expired' || context.signal.aborted) await wait.onDecided();
    }
    return answered(
      deps,
      stage,
      tool,
      approval,
      context,
      approvedEffect(stage, tool, approval, key),
    );
  };
}

/** What the chat's answers say about a call: run it, ask about it, or refuse it. */
type Verdict = 'run' | 'ask' | { refused: string };

/** One key whether an external action ran unasked or once approved, so neither runs it again. */
function effectKey(actionKey: string): string {
  return `action:${actionKey}`;
}

const EffectIntent = z.object({ key: z.string() });

/**
 * What an approved call runs as. Sandbox work runs once per approval. An external action shares
 * its unasked key, except one an older engine carried out under its approval's id.
 */
function approvedEffect(
  stage: StageContext,
  tool: EngineTool,
  approval: Approval,
  actionKey: string,
): string {
  const own = `approved:${approval.id}`;
  if (!tool.external) return own;
  const ranAsOwn = stage.journal.some(
    (entry) =>
      entry.kind === 'effect.intent' &&
      EffectIntent.safeParse(entry.data).data?.key.endsWith(`:${own}`),
  );
  return ranAsOwn ? own : effectKey(actionKey);
}

/**
 * Wait for the user's decision on a held call. If the agent hangs up on the call first, nobody
 * would hear the outcome, so the approval expires and nothing is done.
 */
async function held(
  deps: ReleaseDeps,
  stage: StageContext,
  approval: Approval,
  context: ToolContext,
): Promise<Approval> {
  const { tenantId } = stage.task;
  try {
    return await deps.approvals.decision(tenantId, approval.id, context.signal);
  } catch (error) {
    if (stage.signal.aborted || !context.signal.aborted) throw error;
    await deps.approvals.expirePending(tenantId, { id: approval.id });
    return (await deps.approvals.get(tenantId, approval.id)) ?? approval;
  }
}

/** Carry out an approved action, once per task even across a restart; anything else is not done. */
async function answered(
  deps: ReleaseDeps,
  stage: StageContext,
  tool: EngineTool,
  approval: Approval,
  context: ToolContext,
  effect: string,
): Promise<ToolOutput> {
  const { action } = approval;
  if (approval.status === 'declined') {
    return { ok: false, error: `Not done: the user declined it (${action.label}).` };
  }
  if (approval.status !== 'approved' && approval.status !== 'done') {
    return { ok: false, error: `Not done: nobody approved it in time (${action.label}).` };
  }
  const output = await carryOut(stage, tool, action.input, context, effect);
  if (output.ok && approval.status === 'approved') {
    await transaction(deps.db, (tx) =>
      deps.approvals.markDone(tx, stage.task.tenantId, approval.id),
    );
  }
  return output;
}

/**
 * Run the call. With an `effectKey` (external actions, and anything the user approved) it runs at
 * most once per task: a failure is recorded like a result, so asked again the agent hears it again
 * rather than the action running twice or looking cut off by a restart. Without one, work inside
 * the sandbox just runs, as ungated tools do.
 */
async function carryOut(
  stage: StageContext,
  tool: EngineTool,
  input: Record<string, unknown>,
  context: ToolContext,
  effectKey: string | undefined,
): Promise<ToolOutput> {
  const run = async (): Promise<ToolOutput> => {
    const value = await tool.run(tool.input.parse(input), context);
    return { ok: true, value: value ?? null };
  };
  if (!effectKey) return run();
  return stage.effect({
    key: effectKey,
    kind: tool.external?.actionType ?? tool.name,
    intent: { tool: tool.name },
    schema: ToolOutput,
    perform: async (): Promise<ToolOutput> => {
      try {
        return await run();
      } catch (error) {
        context.signal.throwIfAborted();
        return { ok: false, error: error instanceof Error ? error.message : 'Tool failed' };
      }
    },
  });
}

function note(text: string): ToolOutput {
  return { ok: true, value: { done: false, note: text } };
}
