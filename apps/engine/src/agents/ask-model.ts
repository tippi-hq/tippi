import { mkdir } from 'node:fs/promises';
import { type Agent, SubscriptionSourceKind } from '@tippi/protocol';
import type { CodexInstall } from '../cli-agents/codex-install.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { newId } from '../ids.js';
import { estimateCost } from '../models/catalog.js';
import { MissingSourceError, type ModelStore, type ModelTarget } from '../models/model-store.js';
import type { Sandbox } from '../sandbox/sandbox.js';
import { modelChain } from './model-chain.js';

const TIMEOUT_MS = 60_000;

export interface AskModelDeps {
  db: Db;
  clock: Clock;
  models: Pick<ModelStore, 'resolve' | 'target' | 'defaultChain'>;
  sandbox: Sandbox;
  codex: CodexInstall;
}

/** None of the agent's models answered: `cause` is the last model's error, if one was tried. */
export class NoModelAnswer extends Error {
  constructor(agentName: string, cause: unknown) {
    super(`${agentName} has no model that answered`, { cause });
    this.name = 'NoModelAnswer';
  }
}

interface Answer {
  text: string;
  usage: { inputTokens: number; outputTokens: number };
}

/**
 * Ask the agent's primary model in a project one question without tools, moving to each backup
 * in turn when one is not set up or fails. A subscription answers through its own CLI, anything else through
 * the AI SDK. Usage is recorded against the agent, outside any task. Once `signal` aborts, no
 * other model is tried.
 */
export async function askModel(
  deps: AskModelDeps,
  tenantId: string,
  agent: Agent,
  projectId: string,
  prompt: string,
  signal?: AbortSignal,
): Promise<string> {
  let lastError: unknown;
  for (const choice of await modelChain(deps, tenantId, agent, projectId)) {
    signal?.throwIfAborted();
    let target: ModelTarget;
    try {
      target = await deps.models.target(tenantId, choice);
    } catch (error) {
      if (error instanceof MissingSourceError) continue;
      throw error;
    }
    let answer: Answer;
    try {
      answer = await ask(deps, tenantId, projectId, target, prompt, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
      continue;
    }
    // Outside the fallback: the model has answered, and asking another would be paid twice.
    await recordUsage(deps, tenantId, agent, target, answer.usage);
    return answer.text;
  }
  throw new NoModelAnswer(agent.name, lastError);
}

async function ask(
  deps: AskModelDeps,
  tenantId: string,
  projectId: string,
  target: ModelTarget,
  prompt: string,
  signal: AbortSignal | undefined,
): Promise<Answer> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const subscription = SubscriptionSourceKind.safeParse(target.kind);
  if (subscription.success) {
    const { runAcpPrompt } = await import('../cli-agents/acp-run.js');
    const cwd = deps.sandbox.root(projectId);
    await mkdir(cwd, { recursive: true });
    const result = await runAcpPrompt({
      kind: subscription.data,
      modelId: target.modelId,
      cwd,
      root: cwd,
      sandbox: deps.sandbox.forCli(projectId),
      ownTools: false,
      prompt: [{ type: 'text', text: prompt }],
      mcpServers: [],
      codex: deps.codex,
      signal: abortSignal,
      onText: () => {},
      onStep: () => {},
    });
    // A CLI stopped mid-answer ends its turn with what it had so far: that is no answer.
    abortSignal.throwIfAborted();
    if (result.stopReason !== 'end_turn') {
      throw new Error(
        `The ${subscription.data} run ended without an answer (${result.stopReason})`,
      );
    }
    return result;
  }
  // Loaded on first use: the AI SDK is heavy, and boot must stay under 1 s.
  const { generateText } = await import('ai');
  const { model } = await deps.models.resolve(tenantId, target);
  const result = await generateText({ model, prompt, abortSignal });
  return {
    text: result.text,
    usage: {
      inputTokens: result.usage.inputTokens ?? 0,
      outputTokens: result.usage.outputTokens ?? 0,
    },
  };
}

async function recordUsage(
  deps: AskModelDeps,
  tenantId: string,
  agent: Agent,
  target: ModelTarget,
  usage: Answer['usage'],
): Promise<void> {
  await deps.db.kysely
    .insertInto('usage_records')
    .values({
      id: newId(),
      tenant_id: tenantId,
      agent_id: agent.id,
      task_id: null,
      model_id: target.modelId,
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cost_micros: estimateCost(target.kind, target.modelId, usage.inputTokens, usage.outputTokens),
      created_at: deps.clock.now(),
    })
    .execute();
}
