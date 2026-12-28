import type { Agent, Message } from '@tippi/protocol';
import { z } from 'zod';
import {
  type ChatDeps,
  NOTHING_NEW,
  type ReplyPromptResult,
  releaseReply,
  writeReply,
} from '../chat/chat-task.js';
import { conversation, instructionsFor, projectBrief } from '../chat/prompt.js';
import { COMPUTER } from '../platform.js';
import type { TaskHandlers } from '../tasks/runner.js';
import type { StageContext } from '../tasks/stage-context.js';
import type { StageOutcome } from '../tasks/stage-machine.js';
import { defineTool, type EngineTool, SELF_GROUP } from '../tools/tool.js';
import type { JobStore } from './job-store.js';
import { localDateTime } from './rule.js';
import { RunInput, type Runs } from './runs.js';

const RUN_NOTE =
  'This turn is a scheduled run, not a new message from the user. Do the job and post the result for the user to read later. Ask a question only if you cannot go on without an answer. Begin with one short line that says what is new: the user’s notification shows it. If this run found nothing new for the user, also call nothing_new.';

export interface RunDeps extends ChatDeps {
  jobs: JobStore;
  runs: Pick<Runs, 'ended'>;
}

const advance = (note: string) => async (): Promise<StageOutcome> => ({ kind: 'advance', note });

/** Lets a run say that it found nothing: its result is posted, and the user isn't notified. */
function nothingNewTool(context: StageContext): EngineTool {
  return defineTool({
    name: 'nothing_new',
    group: SELF_GROUP,
    description:
      'Say that this scheduled run found nothing new for the user, such as no new emails or no change since the last run. Your result is still posted, but they get no notification. Don’t call it if they asked to hear about every run, if something went wrong, or if in doubt.',
    input: z.object({}),
    label: () => 'Found nothing new',
    async run() {
      await context.step(NOTHING_NEW, z.literal(true), async () => true as const);
      return { ok: true };
    },
  });
}

/** A scheduled run writes its result into its post the way a chat reply does. */
export function runHandlers(deps: RunDeps): TaskHandlers {
  return {
    frame: advance('Read the job'),
    work: (context) => writeReply(deps, context, (agent) => runPrompt(deps, context, agent)),
    check: advance('Result written'),
    release: (context) => releaseReply(deps, context),
    ended: deps.runs.ended,
  };
}

/**
 * The chat so far, then the job's instruction as the turn to answer. A run starts fresh, so a CLI
 * agent reads the whole chat rather than resuming a session.
 */
async function runPrompt(
  deps: RunDeps,
  context: StageContext,
  agent: Agent,
): Promise<ReplyPromptResult | undefined> {
  const { task } = context;
  const input = RunInput.parse(task.input);
  const job = await deps.jobs.get(task.tenantId, input.scheduledJobId);
  if (!job) return undefined;
  const now = deps.clock.now();
  const due = job.lastRun?.dueAt ?? now;
  const turn: Message = {
    // The run's own post: the conversation is everything before it.
    id: input.replyId,
    sessionId: job.sessionId,
    author: 'user',
    agentId: null,
    taskId: null,
    replyTo: null,
    content: `Scheduled run of the job "${job.name}" (job ${job.id}), due ${localDateTime(due, deps.jobs.zoneOf(job))} on ${job.timeZone ? `the ${job.timeZone} clock` : `the ${COMPUTER}'s clock`}. Do this now:\n${job.instruction}`,
    parts: [],
    steps: [],
    attachments: [],
    status: 'complete',
    createdAt: now,
    updatedAt: now,
  };
  return {
    message: turn,
    instructions: `${instructionsFor(agent, await projectBrief(deps.db, task.tenantId, task.projectId), now, job.sessionId)}\n\n${RUN_NOTE}`,
    messages: await conversation(deps, task.tenantId, turn, task.agentId),
    ownTools: [nothingNewTool(context)],
  };
}
