import { createHash } from 'node:crypto';
import type { Approval } from '@tippi/protocol';
import type { Approvals } from '../chat/approvals.js';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import { ToolOutput } from '../tools/run-tool.js';
import type { EngineTool, ToolContext } from '../tools/tool.js';
import { ApprovalWait, type StageContext } from './stage-context.js';

export interface ReleaseDeps {
  db: Db;
  approvals: Approvals;
}

/** Decides what happens to one external action, before anything leaves the building. */
export type ReleaseFn = (
  tool: EngineTool,
  input: Record<string, unknown>,
  label: string,
  context: ToolContext,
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
 * The release gate (SAFE-2). Internal work runs freely; anything with an external effect is asked
 * about in the chat. Approving it is its release: it runs once, and the agent gets its result.
 */
export function releaseGate(
  deps: ReleaseDeps,
  stage: StageContext,
  agentId: string,
  wait: ReleaseWait,
): ReleaseFn {
  const { task } = stage;
  return async (tool, input, label, context) => {
    const sessionId = task.sessionId;
    if (!sessionId) {
      return note('Nobody is here to approve that. Describe what you would do instead.');
    }
    const key = actionKey(tool.name, input);
    let approval =
      (await deps.approvals.forAction(task.tenantId, task.id, key)) ??
      (await transaction(deps.db, (tx) =>
        deps.approvals.add(tx, {
          tenantId: task.tenantId,
          sessionId,
          taskId: task.id,
          agentId,
          actionKey: key,
          action: {
            tool: tool.name,
            actionType: tool.external?.actionType ?? tool.name,
            label,
            input,
          },
        }),
      ));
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
    return carryOut(deps, stage, tool, approval, context);
  };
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

/** Run an approved action once per task, even across a restart; anything else is not done. */
async function carryOut(
  deps: ReleaseDeps,
  stage: StageContext,
  tool: EngineTool,
  approval: Approval,
  context: ToolContext,
): Promise<ToolOutput> {
  const { action } = approval;
  if (approval.status === 'declined') {
    return { ok: false, error: `Not done: the user declined it (${action.label}).` };
  }
  if (approval.status !== 'approved' && approval.status !== 'done') {
    return { ok: false, error: `Not done: nobody approved it in time (${action.label}).` };
  }
  // A failure is recorded like a result: asked again, the agent hears it again, rather than the
  // action running twice or looking cut off by a restart.
  const output = await stage.effect({
    key: `approved:${approval.id}`,
    kind: action.actionType,
    intent: { tool: action.tool, approvalId: approval.id },
    schema: ToolOutput,
    perform: async (): Promise<ToolOutput> => {
      try {
        const value = await tool.run(tool.input.parse(action.input), context);
        return { ok: true, value: value ?? null };
      } catch (error) {
        context.signal.throwIfAborted();
        return { ok: false, error: error instanceof Error ? error.message : 'Tool failed' };
      }
    },
  });
  if (output.ok && approval.status === 'approved') {
    await transaction(deps.db, (tx) =>
      deps.approvals.markDone(tx, stage.task.tenantId, approval.id),
    );
  }
  return output;
}

function note(text: string): ToolOutput {
  return { ok: true, value: { done: false, note: text } };
}
