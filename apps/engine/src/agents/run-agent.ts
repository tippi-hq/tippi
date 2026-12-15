import {
  type Agent,
  type ModelSourceKind,
  type Scope,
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
import { SELF_GROUP } from '../proactivity/tools.js';
import { releaseGate } from '../tasks/release-gate.js';
import { EscalationError, type StageContext } from '../tasks/stage-context.js';
import { teamNews } from '../team/announcements.js';
import type { EngineTool } from '../tools/tool.js';
import type { AgentStore } from './agent-store.js';

const MAX_TURNS = 20;

export interface RunAgentDeps {
  db: Db;
  clock: Clock;
  agents: Pick<AgentStore, 'monthlyLimitReached'>;
  models: Pick<ModelStore, 'resolve' | 'target'>;
  tools: readonly EngineTool[];
  grants: ToolGrants;
  inbox: InboxStore;
  /** Engine home: workspace folders live under it. */
  home: string;
}

export interface RunAgentOptions {
  instructions: string;
  messages: ModelMessage[];
  /** Without tools, e.g. for a decision. Default: the task's tools. */
  withTools?: boolean;
  /** For delegated work: the agent that asked, whose authority caps this one's (MA-4). */
  requester?: Agent;
  onDelta?(delta: string): void;
  onActivity?(activity: ToolActivity): void;
}

/** The tools a task may use: its scope's groups, plus the agent's own (goals, findings). */
export function toolsInScope(tools: readonly EngineTool[], scope: Scope): EngineTool[] {
  return tools.filter((tool) => tool.group === SELF_GROUP || scope.tools.includes(tool.group));
}

/**
 * Run the agent on its model for one stage: a subscription through its own CLI, anything else
 * through the agent loop. External tools pass the release gate; usage is recorded per call, and
 * the monthly limit is a hard stop (SAFE-3). A missing model is a question for the user.
 */
export async function runAgent(
  deps: RunAgentDeps,
  context: StageContext,
  agent: Agent,
  options: RunAgentOptions,
): Promise<string> {
  const { task } = context;
  if (await deps.agents.monthlyLimitReached(task.tenantId, agent)) {
    throw new EscalationError(
      `${agent.name} has used this month's budget. Raise it on the agent's page to keep going.`,
    );
  }
  const tools = options.withTools === false ? [] : toolsInScope(deps.tools, task.scope);
  const release = releaseGate(deps, context, agent, () => deps.clock.now(), options.requester);
  const news = await teamNews(deps.db, task.tenantId, agent.id, deps.clock.now());
  const instructions = news ? `${options.instructions}\n\n${news}` : options.instructions;
  const onDelta = options.onDelta ?? (() => {});
  const onActivity = options.onActivity ?? (() => {});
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
      context,
      grants: deps.grants,
      home: deps.home,
      kind: SubscriptionSourceKind.parse(target.kind),
      modelId: target.modelId,
      instructions,
      messages: options.messages,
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
    models: async () => ({
      primary: await askIfMissing(agent.model, (alias) =>
        deps.models.resolve(task.tenantId, alias),
      ),
      fallback: agent.fallbackModel
        ? await deps.models.resolve(task.tenantId, agent.fallbackModel).catch(() => undefined)
        : undefined,
    }),
    instructions,
    messages: options.messages,
    tools,
    maxTurns: MAX_TURNS,
    onDelta,
    onActivity,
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
