import {
  type Agent,
  type ModelSourceKind,
  SubscriptionSourceKind,
  type ToolActivity,
} from '@dotkin/protocol';
import type { ModelMessage } from 'ai';
import { cliReply } from '../chat/cli-reply.js';
import type { ToolGrants } from '../cli-agents/tool-grants.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { newId } from '../ids.js';
import type { InboxStore } from '../inbox/inbox-store.js';
import { estimateCost } from '../models/catalog.js';
import { type ModelStore, UnknownAliasError } from '../models/model-store.js';
import { releaseGate } from '../tasks/release-gate.js';
import { EscalationError, type StageContext } from '../tasks/stage-context.js';
import type { EngineTool } from '../tools/tool.js';

const MAX_TURNS = 20;

export interface RunAgentDeps {
  db: Db;
  clock: Clock;
  models: Pick<ModelStore, 'resolve' | 'target'>;
  grants: ToolGrants;
  inbox: InboxStore;
  /** Engine home: workspace folders live under it. */
  home: string;
}

export interface RunAgentOptions {
  agent: Agent;
  instructions: string;
  messages: ModelMessage[];
  tools: readonly EngineTool[];
  onDelta(text: string): void;
  onActivity(activity: ToolActivity): void;
}

/**
 * Think and act as the agent within one stage: through the user's subscription CLI or an API
 * model, journaled so a crash resumes mid-way. Tools with an external effect pass the release
 * gate. Usage is recorded per model call. Returns the agent's final text.
 */
export async function runAgent(
  deps: RunAgentDeps,
  context: StageContext,
  options: RunAgentOptions,
): Promise<string> {
  const { task } = context;
  const { agent, ...turn } = options;
  const release = releaseGate(deps, context, agent, () => deps.clock.now());
  const recordUsage = async (
    model: { alias: string; kind: ModelSourceKind; modelId: string },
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
        alias: model.alias,
        model_id: model.modelId,
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cost_micros: costMicros,
        created_at: deps.clock.now(),
      })
      .execute();
  };

  const target = await askIfMissing(agent.model, (alias) =>
    deps.models.target(task.tenantId, alias),
  );
  if (SubscriptionSourceKind.safeParse(target.kind).success) {
    return cliReply({
      ...turn,
      context,
      grants: deps.grants,
      home: deps.home,
      kind: SubscriptionSourceKind.parse(target.kind),
      modelId: target.modelId,
      release,
      onUsage: (usage) => recordUsage(target, usage),
    });
  }
  // Loaded on first use: the AI SDK is the heaviest import, and boot must stay under 1 s.
  const { runAgentLoop } = await import('./agent-loop.js');
  const result = await runAgentLoop({
    ...turn,
    context,
    models: async () => ({
      primary: await askIfMissing(agent.model, (alias) =>
        deps.models.resolve(task.tenantId, alias),
      ),
      fallback: agent.fallbackModel
        ? await deps.models.resolve(task.tenantId, agent.fallbackModel).catch(() => undefined)
        : undefined,
    }),
    maxTurns: MAX_TURNS,
    release,
    onUsage: recordUsage,
  });
  return result.text;
}

/** A missing model is a question for the user, not a failure. */
async function askIfMissing<T>(alias: string, lookup: (alias: string) => Promise<T>): Promise<T> {
  try {
    return await lookup(alias);
  } catch (error) {
    if (error instanceof UnknownAliasError) {
      throw new EscalationError(
        `I don't have a model to think with yet: "${alias}" isn't set up. Add one in Settings → Models.`,
      );
    }
    throw error;
  }
}
