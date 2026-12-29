import { type Agent, LocalSourceKind, SubscriptionSourceKind } from '@tippi/protocol';
import type { ModelMessage } from 'ai';
import type { Approvals } from '../chat/approvals.js';
import { type CliResume, cliReply } from '../chat/cli-reply.js';
import type { MediaTaken } from '../chat/prompt.js';
import type { CodexInstall } from '../cli-agents/codex-install.js';
import type { KeptAgents } from '../cli-agents/kept-agents.js';
import type { ToolGrants } from '../cli-agents/tool-grants.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { newId } from '../ids.js';
import { log } from '../log.js';
import { estimateCost } from '../models/catalog.js';
import { MissingSourceError, type ModelStore, type ModelTarget } from '../models/model-store.js';
import { RetryableError } from '../queue/job.js';
import type { Sandbox } from '../sandbox/sandbox.js';
import type { Snapshots } from '../snapshots/snapshots.js';
import { releaseGate } from '../tasks/release-gate.js';
import type { TaskRunner } from '../tasks/runner.js';
import { EscalationError, type StageContext } from '../tasks/stage-context.js';
import { teamNews } from '../team/announcements.js';
import { type ToolCatalog, uniqueTools } from '../tools/catalog.js';
import { SEES_IMAGES } from '../tools/run-tool.js';
import type { EngineTool } from '../tools/tool.js';
import { modelChain } from './model-chain.js';
import { ModelFailure } from './model-failure.js';
import type { OnStep } from './steps.js';

const MAX_TURNS = 20;
const NO_MODEL =
  "I don't have a model to think with. Pick one in my settings: open this agent and choose its models.";

export interface RunAgentDeps {
  db: Db;
  clock: Clock;
  models: Pick<ModelStore, 'resolve' | 'target' | 'defaultChain'>;
  tools: ToolCatalog;
  grants: ToolGrants;
  kept: KeptAgents;
  codex: CodexInstall;
  approvals: Approvals;
  sandbox: Sandbox;
  snapshots: Snapshots;
  runner: Pick<TaskRunner, 'showHeld'>;
}

export interface RunAgentOptions {
  instructions: string;
  messages: ModelMessage[];
  /** Without tools, e.g. for a decision. Default: the task's tools. */
  withTools?: boolean;
  /** Tools for this kind of task alone, beside those its scope grants. */
  ownTools?: readonly EngineTool[];
  onDelta?(delta: string): void;
  /** Each agent-loop turn's text, replayed ones included. */
  onTurn?(turnNumber: number, text: string): void;
  /** Its thoughts, plan and tool calls as they happen, those replayed from the journal included. */
  onStep?: OnStep;
  /** A model starts on the reply: the first, or another once that failed. */
  onModel?(): void;
  /** A CLI agent starts waiting inside its run for the user's decision. */
  onHold?(): Promise<void>;
  /** A CLI agent waited inside its run for the user's decision, and carries on now. */
  onDecided?(): Promise<void>;
  /** The CLI session an earlier reply left, for a CLI agent to carry on in. */
  cliResume?(): Promise<CliResume | undefined>;
}

/**
 * Run the agent for one stage on its primary model (its own, else its project's, else the app's
 * default), moving to each backup in turn when a model
 * fails (AGT-3). Turns already committed are replayed from the journal, not asked again. A
 * subscription runs through its own CLI, anything else through the agent loop. External tools
 * pass the release gate, and usage is recorded per call. When none works, those that refused the
 * request are asked again without its PDFs, then without its images. No working model is a question
 * for the user.
 */
export async function runAgent(
  deps: RunAgentDeps,
  context: StageContext,
  agent: Agent,
  options: RunAgentOptions,
): Promise<string> {
  const { task } = context;
  const allTools =
    options.withTools === false
      ? []
      : uniqueTools([...(options.ownTools ?? []), ...(await deps.tools(task))]);
  const news = await teamNews(deps.db, task.tenantId, task.projectId, agent.id, deps.clock.now());
  const instructions = news ? `${options.instructions}\n\n${news}` : options.instructions;
  const onDelta = options.onDelta ?? (() => {});
  const onStep = options.onStep ?? (() => {});
  const onHold = options.onHold ?? (async () => {});
  const onDecided = options.onDecided ?? (async () => {});
  // The approvals a CLI agent's calls are held on: the task waits for the user until none is left.
  const held = new Set<string>();
  const showHeld = () =>
    deps.runner
      .showHeld(task.tenantId, task.id, () => held.values().next().value)
      // Only the indicator failed: the call still waits for, or acts on, the user's decision, and
      // the stage's end clears what is shown.
      .catch((error: unknown) => log.error('agent.show_held_failed', error, { taskId: task.id }));
  const recordUsage = async (
    model: ModelTarget,
    usage: { inputTokens: number; outputTokens: number },
  ) => {
    const costMicros = estimateCost(
      model.kind,
      model.modelId,
      usage.inputTokens,
      usage.outputTokens,
    );
    context.addUsage({ ...usage, costMicros });
    await deps.db.kysely
      .insertInto('usage_records')
      .values({
        id: newId(),
        tenant_id: task.tenantId,
        agent_id: agent.id,
        task_id: task.id,
        model_id: model.modelId,
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cost_micros: costMicros,
        created_at: deps.clock.now(),
      })
      .execute();
  };

  const runOn = async (target: ModelTarget, taken: MediaTaken): Promise<string> => {
    options.onModel?.();
    // Local models mostly read text only, and an image or PDF would fail the whole reply.
    const textOnly = LocalSourceKind.safeParse(target.kind).success;
    const media = textOnly ? 'none' : taken;
    const tools =
      media === 'none' ? allTools.filter((each) => !SEES_IMAGES.has(each.name)) : allTools;
    if (SubscriptionSourceKind.safeParse(target.kind).success) {
      // A CLI agent can't be paused, so its gated calls are held open until the user decides.
      try {
        return await cliReply({
          context,
          grants: deps.grants,
          kept: deps.kept,
          codex: deps.codex,
          sandbox: deps.sandbox,
          snapshots: deps.snapshots,
          kind: SubscriptionSourceKind.parse(target.kind),
          modelId: target.modelId,
          instructions,
          messages: options.messages,
          resume: options.cliResume,
          tools,
          onDelta,
          onStep,
          release: releaseGate(deps, context, agent.id, {
            kind: 'hold',
            onHold: async (approvalId) => {
              held.add(approvalId);
              await onHold();
              await showHeld();
            },
            onWaited: async (approvalId) => {
              held.delete(approvalId);
              await showHeld();
            },
            onDecided,
          }),
          onUsage: (usage) => recordUsage(target, usage),
        });
      } finally {
        // Whatever it stopped waiting for can no longer reach it.
        await deps.approvals.expirePending(task.tenantId, { taskId: task.id });
      }
    }
    // Loaded on first use: the AI SDK is the heaviest import, and boot must stay under 1 s.
    const { runAgentLoop } = await import('./agent-loop.js');
    const result = await runAgentLoop({
      context,
      model: () => deps.models.resolve(task.tenantId, target),
      instructions,
      messages: options.messages,
      media,
      tools,
      maxTurns: MAX_TURNS,
      onDelta,
      onTurn: options.onTurn ?? (() => {}),
      onStep,
      // The loop parks the task at a gated call and replays its journal once the user decides.
      release: releaseGate(deps, context, agent.id, { kind: 'park' }),
      onUsage: recordUsage,
    });
    return result.text;
  };

  let failure: ModelFailure | undefined;
  const refusing: ModelTarget[] = [];
  for (const choice of await modelChain(deps, task.tenantId, agent, task.projectId)) {
    let target: ModelTarget;
    try {
      target = await deps.models.target(task.tenantId, choice);
    } catch (error) {
      if (error instanceof MissingSourceError) continue;
      throw error;
    }
    if (failure) await context.note(`The model before failed; trying ${target.modelId}.`);
    try {
      return await runOn(target, 'all');
    } catch (error) {
      if (!(error instanceof ModelFailure)) throw error;
      failure = error;
      if (error.refused) refusing.push(target);
    }
  }
  for (const media of ['images', 'none'] as const) {
    for (const target of refusing) {
      await context.note(
        `Trying ${target.modelId} again without ${media === 'images' ? 'PDFs' : 'images'}.`,
      );
      try {
        return await runOn(target, media);
      } catch (error) {
        if (!(error instanceof ModelFailure)) throw error;
        // An outage passes: the task tries again later, rather than failing for the refusal.
        if (error.taskError instanceof RetryableError) failure = error;
      }
    }
  }
  throw failure?.taskError ?? new EscalationError(NO_MODEL, { failure: true });
}
