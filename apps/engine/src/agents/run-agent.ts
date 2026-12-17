import {
  type Agent,
  LocalSourceKind,
  SubscriptionSourceKind,
  type ToolActivity,
} from '@tippi/protocol';
import type { ModelMessage } from 'ai';
import type { Approvals } from '../chat/approvals.js';
import { cliReply } from '../chat/cli-reply.js';
import { withoutImages } from '../chat/prompt.js';
import type { CodexInstall } from '../cli-agents/codex-install.js';
import type { ToolGrants } from '../cli-agents/tool-grants.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { newId } from '../ids.js';
import { estimateCost } from '../models/catalog.js';
import { MissingSourceError, type ModelStore, type ModelTarget } from '../models/model-store.js';
import { releaseGate } from '../tasks/release-gate.js';
import { EscalationError, type StageContext } from '../tasks/stage-context.js';
import { teamNews } from '../team/announcements.js';
import type { ToolCatalog } from '../tools/catalog.js';
import { ModelFailure } from './model-failure.js';

const MAX_TURNS = 20;
const NO_MODEL =
  "I don't have a model to think with. Pick one in my settings: open this agent and choose its models.";

export interface RunAgentDeps {
  db: Db;
  clock: Clock;
  models: Pick<ModelStore, 'resolve' | 'target'>;
  tools: ToolCatalog;
  grants: ToolGrants;
  codex: CodexInstall;
  approvals: Approvals;
  /** Engine home: workspace folders live under it. */
  home: string;
}

export interface RunAgentOptions {
  instructions: string;
  messages: ModelMessage[];
  /** Without tools, e.g. for a decision. Default: the task's tools. */
  withTools?: boolean;
  onDelta?(delta: string): void;
  onActivity?(activity: ToolActivity): void;
}

/**
 * Run the agent for one stage on its primary model, moving to each backup in turn when a model
 * fails (AGT-3). Turns already committed are replayed from the journal, not asked again. A
 * subscription runs through its own CLI, anything else through the agent loop. External tools
 * pass the release gate, and usage is recorded per call. No working model is a question for the
 * user.
 */
export async function runAgent(
  deps: RunAgentDeps,
  context: StageContext,
  agent: Agent,
  options: RunAgentOptions,
): Promise<string> {
  const { task } = context;
  const tools = options.withTools === false ? [] : await deps.tools(task);
  const release = releaseGate(deps, context, agent.id);
  const news = await teamNews(deps.db, task.tenantId, agent.id, deps.clock.now());
  const instructions = news ? `${options.instructions}\n\n${news}` : options.instructions;
  const onDelta = options.onDelta ?? (() => {});
  const onActivity = options.onActivity ?? (() => {});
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

  const runOn = async (target: ModelTarget): Promise<string> => {
    // Local models mostly read text only, and an image would fail the whole reply.
    const messages = LocalSourceKind.safeParse(target.kind).success
      ? withoutImages(options.messages)
      : options.messages;
    if (SubscriptionSourceKind.safeParse(target.kind).success) {
      return cliReply({
        context,
        grants: deps.grants,
        codex: deps.codex,
        home: deps.home,
        kind: SubscriptionSourceKind.parse(target.kind),
        modelId: target.modelId,
        instructions,
        messages,
        tools,
        onDelta,
        onActivity,
        release,
        onUsage: (usage) => recordUsage(target, usage),
      });
    }
    // Loaded on first use: the AI SDK is the heaviest import, and boot must stay under 1 s.
    const { runAgentLoop } = await import('./agent-loop.js');
    const result = await runAgentLoop({
      context,
      model: () => deps.models.resolve(task.tenantId, target),
      instructions,
      messages,
      tools,
      maxTurns: MAX_TURNS,
      onDelta,
      onActivity,
      release,
      onUsage: recordUsage,
    });
    return result.text;
  };

  let failure: ModelFailure | undefined;
  for (const choice of agent.models) {
    let target: ModelTarget;
    try {
      target = await deps.models.target(task.tenantId, choice);
    } catch (error) {
      if (error instanceof MissingSourceError) continue;
      throw error;
    }
    if (failure) await context.note(`The model before failed; trying ${target.modelId}.`);
    try {
      return await runOn(target);
    } catch (error) {
      if (!(error instanceof ModelFailure)) throw error;
      failure = error;
    }
  }
  throw failure?.taskError ?? new EscalationError(NO_MODEL, { failure: true });
}
