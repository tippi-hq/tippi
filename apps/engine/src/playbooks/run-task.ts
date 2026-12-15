import type { PlaybookStep } from '@dotkin/protocol';
import { z } from 'zod';
import { transaction } from '../db/transaction.js';
import type { StageHandlers } from '../tasks/runner.js';
import type { StageContext } from '../tasks/stage-context.js';
import type { StageOutcome } from '../tasks/stage-machine.js';
import { isFinal } from '../tasks/task-store.js';
import { parseSteps } from './document.js';
import { PLAYBOOK_STEP_TASK, type PlaybookDeps, StepResult } from './step-task.js';

export const PLAYBOOK_RUN_TASK = 'playbook.run';

/** A checkpoint shows the latest output; a long one is cut for the inbox. */
const MAX_CHECKPOINT_BODY = 10_000;

const StepFailure = z.object({ error: z.string() });

const advance = (note: string) => async (): Promise<StageOutcome> => ({ kind: 'advance', note });

/**
 * A playbook run (PB-2, PB-4). Work goes through the steps in order: each step is a child task,
 * and each checkpoint waits for the user's approval in the inbox. Each child is journaled and
 * each checkpoint asked once (keyed in the inbox) before the run waits on it, so after a crash or
 * a wake the loop replays finished steps from their results and never does one twice.
 */
export function playbookRunHandlers(deps: PlaybookDeps): StageHandlers {
  return {
    frame: advance('Read the playbook'),
    work: (context) => runSteps(deps, context),
    check: advance('Every step finished'),
    release: async (context) => ({
      kind: 'done',
      result: { playbookId: context.task.input.playbookId ?? null },
      note: 'Run finished',
    }),
  };
}

async function runSteps(deps: PlaybookDeps, context: StageContext): Promise<StageOutcome> {
  const { task } = context;
  const run = await deps.store.run(task.tenantId, task.id);
  if (!run) return { kind: 'fail', reason: 'This run has no playbook' };
  const steps = parseSteps(run.document);
  if (steps.length === 0) {
    return { kind: 'fail', reason: 'The playbook has no steps. Write them as a numbered list.' };
  }
  const sections: string[] = [];
  let latest: string | undefined;
  const record = (index: number, step: PlaybookStep, text: string) => {
    latest = text;
    sections.push(`### ${index + 1}. ${step.text.split('\n')[0]}\n\n${text}`);
    return deps.store.setOutput(task.tenantId, task.id, sections.join('\n\n'));
  };

  for (const [index, step] of steps.entries()) {
    if (step.checkpoint) {
      const item = await askAtCheckpoint(deps, context, index, step, run.title, latest);
      if (item.status === 'pending') {
        return {
          kind: 'wait',
          reason: { kind: 'approval', approvalId: item.id },
          note: `Checkpoint at step ${index + 1}: waiting for your approval`,
        };
      }
      if (item.status !== 'approved' && item.status !== 'done') {
        await record(
          index,
          step,
          `Stopped here: you said no${item.note ? ` (${item.note})` : ''}.`,
        );
        return { kind: 'advance', note: `Stopped at the checkpoint in step ${index + 1}` };
      }
      await record(index, step, 'Approved.');
      continue;
    }

    const childId = await context.spawnChild(`step:${index}`, {
      kind: PLAYBOOK_STEP_TASK,
      input: { stepIndex: index },
      goal: `Step ${index + 1} of "${run.title}": ${step.text.slice(0, 200)}`,
      doneWhen: 'The step is done and its result written up',
      scope: task.scope,
      budget: {},
    });
    const child = await deps.tasks.get(task.tenantId, childId);
    if (!child || !isFinal(child)) {
      return {
        kind: 'wait',
        reason: { kind: 'child', taskId: childId },
        note: `Running step ${index + 1}`,
      };
    }
    if (child.state !== 'done') {
      const failure = StepFailure.safeParse(child.result);
      return {
        kind: 'fail',
        reason: `Step ${index + 1} ${child.state}${failure.success ? `: ${failure.data.error}` : ''}`,
      };
    }
    await record(index, step, StepResult.parse(child.result).output);
  }
  return { kind: 'advance', note: `Did all ${steps.length} steps` };
}

/** The checkpoint's approval, asked for once per run. */
async function askAtCheckpoint(
  deps: PlaybookDeps,
  context: StageContext,
  index: number,
  step: PlaybookStep,
  title: string,
  latest: string | undefined,
) {
  const { task } = context;
  const actionKey = `checkpoint:${index}`;
  const existing = await deps.inbox.forAction(task.tenantId, task.id, actionKey);
  if (existing) return existing;
  return transaction(deps.db, (tx) =>
    deps.inbox.add(tx, {
      tenantId: task.tenantId,
      agentId: task.agentId,
      taskId: task.id,
      kind: 'approval',
      title: `${title}: ${step.text.split('\n')[0]}`,
      body: latest?.slice(0, MAX_CHECKPOINT_BODY) ?? '',
      why: `A checkpoint in this playbook (step ${index + 1}): the run goes on once you approve.`,
      actionKey,
    }),
  );
}
