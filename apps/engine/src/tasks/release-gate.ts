import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Approvals } from '../chat/approvals.js';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import type { ToolOutput } from '../tools/run-tool.js';
import type { EngineTool, ToolContext } from '../tools/tool.js';
import type { StageContext } from './stage-context.js';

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

/** Same tool and input in the same task: the same action, asked about once. */
export function actionKey(tool: string, input: unknown): string {
  return createHash('sha256')
    .update(`${tool}\n${JSON.stringify(input)}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * The release gate (SAFE-2). Internal work runs freely; anything with an external effect is asked
 * about in the chat, and carried out in Release once the user approves.
 */
export function releaseGate(deps: ReleaseDeps, stage: StageContext, agentId: string): ReleaseFn {
  const { task } = stage;
  return async (tool, input, label) => {
    if (!task.sessionId) {
      return note('Nobody is here to approve that. Describe what you would do instead.');
    }
    const key = actionKey(tool.name, input);
    const existing = await deps.approvals.forAction(task.tenantId, task.id, key);
    if (!existing) {
      const sessionId = task.sessionId;
      await transaction(deps.db, (tx) =>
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
      );
    }
    return note(
      'Waiting for the user to approve it in the chat. It happens once they approve; tell them.',
    );
  };
}

function note(text: string): ToolOutput {
  return { ok: true, value: { done: false, note: text } };
}

/**
 * The Release stage's half of approvals: wait while any are pending, then carry out the approved
 * ones exactly once. Returns what happened, one line per action.
 */
export async function releaseApproved(
  deps: ReleaseDeps,
  stage: StageContext,
  tools: readonly EngineTool[],
  context: ToolContext,
): Promise<{ waitFor: string } | { outcomes: string[] }> {
  const { task } = stage;
  const approvals = await deps.approvals.ofTask(task.tenantId, task.id);
  const pending = approvals.find((approval) => approval.status === 'pending');
  if (pending) return { waitFor: pending.id };
  const outcomes: string[] = [];
  for (const approval of approvals) {
    const { action } = approval;
    if (approval.status === 'declined') {
      outcomes.push(`Not done, you declined it: ${action.label}`);
      continue;
    }
    const tool = tools.find((candidate) => candidate.name === action.tool);
    if (!tool) {
      outcomes.push(`Could not do it, the tool is gone: ${action.label}`);
      continue;
    }
    await stage.effect({
      key: `approved:${approval.id}`,
      kind: action.actionType,
      intent: { tool: action.tool, approvalId: approval.id },
      schema: z.unknown(),
      perform: () => tool.run(tool.input.parse(action.input), context),
    });
    if (approval.status === 'approved') {
      await transaction(deps.db, (tx) => deps.approvals.markDone(tx, task.tenantId, approval.id));
    }
    outcomes.push(`Done: ${action.label}`);
  }
  return { outcomes };
}
