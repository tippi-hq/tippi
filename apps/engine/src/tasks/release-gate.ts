import { createHash } from 'node:crypto';
import { type Agent, LadderLevel } from '@dotkin/protocol';
import { z } from 'zod';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import type { InboxStore } from '../inbox/inbox-store.js';
import type { ToolOutput } from '../tools/run-tool.js';
import type { EngineTool, ToolContext } from '../tools/tool.js';
import type { StageContext } from './stage-context.js';

export interface ReleaseDeps {
  db: Db;
  inbox: InboxStore;
}

/** Decides what happens to one external action, before anything leaves the building. */
export type ReleaseFn = (
  tool: EngineTool,
  input: Record<string, unknown>,
  label: string,
  context: ToolContext,
) => Promise<ToolOutput>;

/** Where an action type sits on the agent's ladder (PRO-5). Unlisted types need approval. */
export function ladderLevel(agent: Agent, actionType: string): LadderLevel {
  return agent.authority[actionType] ?? 'draft';
}

/** The less autonomous of two ladder levels. */
export function lowerLevel(a: LadderLevel, b: LadderLevel): LadderLevel {
  return LadderLevel.options.indexOf(a) <= LadderLevel.options.indexOf(b) ? a : b;
}

export function inShadowWeek(agent: Agent, now: number): boolean {
  return agent.shadowUntil !== null && agent.shadowUntil > now;
}

/** Same tool and input in the same task: the same action, asked about once. */
export function actionKey(tool: string, input: unknown): string {
  return createHash('sha256')
    .update(`${tool}\n${JSON.stringify(input)}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * The release gate (SAFE-2, PRO-2, PRO-5). Internal work runs freely; anything with an external
 * effect is checked against the shadow week and the agent's ladder for its action type:
 * notice/suggest never act, draft asks for approval (carried out in Release once approved),
 * do-then-tell acts and reports, do-quietly acts. Acting goes through `effect`, so a crash never
 * repeats it.
 */
export function releaseGate(
  deps: ReleaseDeps,
  stage: StageContext,
  agent: Agent,
  now: () => number,
  /** For delegated work: the agent that asked. Its ladder and shadow week cap this one's (MA-4). */
  requester?: Agent,
): ReleaseFn {
  const { task } = stage;
  return async (tool, input, label, context) => {
    const actionType = tool.external?.actionType ?? tool.name;
    const key = actionKey(tool.name, input);
    const action = { tool: tool.name, actionType, label, input };
    const base = { tenantId: task.tenantId, agentId: agent.id, taskId: task.id };

    if (inShadowWeek(agent, now()) || (requester && inShadowWeek(requester, now()))) {
      await transaction(deps.db, (tx) =>
        deps.inbox.add(tx, {
          ...base,
          kind: 'shadow',
          title: `Would have: ${label}`,
          why: 'Shadow week: the agent reports what it would do, and nothing runs.',
          action,
          status: 'done',
        }),
      );
      return note('Shadow week: nothing was done. Tell the user what you would have done and why.');
    }

    const level = requester
      ? lowerLevel(ladderLevel(agent, actionType), ladderLevel(requester, actionType))
      : ladderLevel(agent, actionType);
    if (level === 'notice' || level === 'suggest') {
      return note(
        `You may not "${actionType}" yourself. Suggest it to the user instead, with a draft if it helps.`,
      );
    }
    if (level === 'draft') {
      const existing = await deps.inbox.forAction(task.tenantId, task.id, key);
      if (!existing) {
        await transaction(deps.db, (tx) =>
          deps.inbox.add(tx, {
            ...base,
            kind: 'approval',
            title: label,
            why: `"${actionType}" needs your approval until you trust ${agent.name} with it.`,
            action,
            actionKey: key,
          }),
        );
      }
      return note(
        'Sent to the user for approval. It happens once they approve; tell them it is waiting.',
      );
    }

    const value = await stage.effect({
      key: `act:${key}`,
      kind: actionType,
      intent: { tool: tool.name },
      schema: z.unknown(),
      perform: () => tool.run(input, context),
    });
    if (level === 'do-then-tell') {
      await transaction(deps.db, (tx) =>
        deps.inbox.add(tx, {
          ...base,
          kind: 'done',
          title: `Done: ${label}`,
          why: `${agent.name} may do "${actionType}" and tell you after.`,
          action,
          status: 'done',
        }),
      );
    }
    return { ok: true, value: value ?? null };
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
  const items = (await deps.inbox.list(task.tenantId, { taskId: task.id })).filter(
    (item) => item.kind === 'approval',
  );
  const pending = items.find((item) => item.status === 'pending');
  if (pending) return { waitFor: pending.id };
  const outcomes: string[] = [];
  for (const item of items) {
    if (!item.action) continue;
    if (item.status === 'rejected') {
      outcomes.push(
        `Not done, you rejected it: ${item.title}${item.note ? ` (${item.note})` : ''}`,
      );
      continue;
    }
    if (item.status !== 'approved' && item.status !== 'done') continue;
    const { action } = item;
    const tool = tools.find((candidate) => candidate.name === action.tool);
    if (!tool) {
      outcomes.push(`Could not do it, the tool is gone: ${item.title}`);
      continue;
    }
    await stage.effect({
      key: `approved:${item.id}`,
      kind: action.actionType,
      intent: { tool: action.tool, approvalId: item.id },
      schema: z.unknown(),
      perform: () => tool.run(tool.input.parse(action.input), context),
    });
    if (item.status === 'approved') {
      await transaction(deps.db, (tx) => deps.inbox.markDone(tx, task.tenantId, item.id));
    }
    outcomes.push(`Done: ${item.title}`);
  }
  return { outcomes };
}
