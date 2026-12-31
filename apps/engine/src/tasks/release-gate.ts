import { createHash } from 'node:crypto';
import type { Approval } from '@tippi/protocol';
import { z } from 'zod';
import type { Approvals } from '../chat/approvals.js';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import { type ChatPermission, listAnswers, lockChat } from '../permissions/chat-permissions.js';
import { listProjectAllows } from '../permissions/project-permissions.js';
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
 * the user already allowed what it covers there or in the chat's project. Everything else runs
 * now. An action asked about runs once it is approved, and the agent gets its result.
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
    // A page-changing step is its one call: its answer and its effect are that call's alone.
    // Installing a program is one question in the task, whichever call needs it first.
    const install = await tool.askFirst?.install?.();
    const key = install
      ? actionKey('install', { install })
      : actionKey(tool.name, tool.actsOutside ? { input, call: context.callId } : input);
    // Asked already in this task (before a replay or restart): its answer stands. Sandbox work
    // that was carried out is done, though: the same call again is new work.
    let approval = await deps.approvals.forAction(task.tenantId, task.id, key);
    if (approval?.status === 'done' && !tool.external && !tool.actsOutside) approval = undefined;
    // Begun before a restart: whether it happened comes first, as its tab may be gone by now.
    if (!approval && tool.actsOutside && ran(stage, callEffect(context))) {
      return carryOut(stage, tool, input, context, callEffect(context));
    }
    if (!approval) {
      const pin = tool.askFirst?.pin;
      const pinned = pin ? Fields.parse(await pin(input, context)) : input;
      // A call asked about once, such as lifting a refusal, asks every time and covers nothing else.
      const once = tool.askFirst?.once === true || install !== undefined;
      const where = tool.askFirst?.coversIn;
      const covers =
        once || tool.askFirst?.install
          ? []
          : where
            ? await where(pinned, context)
            : coverage(tool, pinned);
      const refusedBy = tool.askFirst?.refusedBy?.(input) ?? [];
      const manual = (task.scope.mode ?? 'manual') === 'manual';
      const mustAsk =
        askFirst ||
        (manual && (tool.external !== undefined || tool.askFirst?.inManual?.(input) === true));
      const always = tool.askFirst?.always ?? 'chat';
      // Project-wide allows count, under the chat's own answers: a Deny in the chat still holds.
      const answersIn = async (db: typeof deps.db.kysely, chat: string) => [
        ...(task.projectId ? await listProjectAllows(db, task.tenantId, task.projectId) : []),
        ...(await listAnswers(db, task.tenantId, chat)),
      ];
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
      let verdict = judge(sessionId ? await answersIn(deps.db.kysely, sessionId) : []);
      if (verdict === 'ask' && !sessionId) {
        return note('Nobody is here to approve that. Describe what you would do instead.');
      }
      if (verdict === 'ask' && sessionId) {
        const asked = (await tool.askFirst?.describe?.(pinned, context)) ?? label;
        const handover = await tool.askFirst?.handover?.(pinned, context);
        const unlock = tool.askFirst?.unlock?.(pinned);
        approval = await transaction(deps.db, async (tx) => {
          // Judged again with the chat held, in case an answer landed meanwhile.
          await lockChat(deps.db, tx, task.tenantId, sessionId);
          verdict = judge(await answersIn(tx.db, sessionId));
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
              input: pinned,
              covers,
              refusedBy,
              once,
              always,
              ...(handover ? { handover } : {}),
              ...(unlock ? { unlock } : {}),
              ...(install ? { install } : {}),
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
        const effect = tool.external
          ? effectKey(key)
          : tool.actsOutside
            ? callEffect(context)
            : undefined;
        return carryOut(stage, tool, pinned, context, effect);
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
    if (approval.action.install) return allowed(deps, stage, tool, approval, input, context);
    return answered(
      deps,
      stage,
      tool,
      approval,
      context,
      approvedEffect(stage, tool, approval, key, context),
    );
  };
}

/** What the chat's answers say about a call: run it, ask about it, or refuse it. */
type Verdict = 'run' | 'ask' | { refused: string };

/** One key whether an external action ran unasked or once approved, so neither runs it again. */
function effectKey(actionKey: string): string {
  return `action:${actionKey}`;
}

/** A page-changing step's key, asked about or not: its call, as a replay makes it again. */
function callEffect(context: ToolContext): string {
  return `call:${context.callId}`;
}

/** Whether the task recorded the intent of an effect under this key, before this pass. */
function ran(stage: StageContext, key: string): boolean {
  return stage.journal.some(
    (entry) =>
      entry.kind === 'effect.intent' &&
      EffectIntent.safeParse(entry.data).data?.key.endsWith(`:${key}`),
  );
}

const EffectIntent = z.object({ key: z.string() });
const Fields = z.record(z.string(), z.unknown());

/**
 * What an approved call runs as. Sandbox work runs once per approval, and a page-changing step
 * once per call. An external action shares its unasked key, except one an older engine carried
 * out under its approval's id.
 */
function approvedEffect(
  stage: StageContext,
  tool: EngineTool,
  approval: Approval,
  actionKey: string,
  context: ToolContext,
): string {
  if (tool.actsOutside) return callEffect(context);
  const own = `approved:${approval.id}`;
  if (!tool.external) return own;
  return ran(stage, own) ? own : effectKey(actionKey);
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

/** What the agent hears about an action nobody said yes to. */
function notApproved({ status, action }: Approval): ToolOutput | undefined {
  if (status === 'approved' || status === 'done') return undefined;
  const why = status === 'declined' ? 'the user declined it' : 'nobody approved it in time';
  return { ok: false, error: `Not done: ${why} (${action.label}).` };
}

/**
 * Run a call whose program the user let tippi install. The yes is for the program, not the call: it
 * runs as itself, as it would with the program there, and again after a failure or a restart.
 */
async function allowed(
  deps: ReleaseDeps,
  stage: StageContext,
  tool: EngineTool,
  approval: Approval,
  input: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolOutput> {
  const refused = notApproved(approval);
  if (refused) return refused;
  const output = await carryOut(stage, tool, input, context, undefined);
  if (output.ok && approval.status === 'approved') {
    await transaction(deps.db, (tx) =>
      deps.approvals.markDone(tx, stage.task.tenantId, approval.id),
    );
  }
  return output;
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
  const refused = notApproved(approval);
  if (refused) return refused;
  // Approved where it was asked: a browser tab that went on to another site isn't covered.
  const stillCovered = async () => {
    const where = tool.askFirst?.coversIn;
    if (!where) return true;
    const keys = (scopes: readonly { key: string }[]) => scopes.map((scope) => scope.key).join();
    return keys(await where(action.input, context)) === keys(action.covers);
  };
  const output = await carryOut(stage, tool, action.input, context, effect, stillCovered);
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
  /** Checked just before it runs: false, and it isn't done. */
  stillCovered: () => Promise<boolean> = async () => true,
): Promise<ToolOutput> {
  const run = async (): Promise<ToolOutput> => {
    if (!(await stillCovered())) {
      return {
        ok: false,
        error:
          'Not done: the page is on another site than the one the user approved. Look at it again, and ask again if it still needs doing.',
      };
    }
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
