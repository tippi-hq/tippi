import type { ToolActivity } from '@dotkin/protocol';
import {
  APICallError,
  isStepCount,
  type ModelMessage,
  modelMessageSchema,
  RetryError,
  ToolLoopAgent,
  type ToolSet,
  tool,
} from 'ai';
import { z } from 'zod';
import type { ResolvedModel } from '../models/model-store.js';
import { RetryableError } from '../queue/job.js';
import { EscalationError, type StageContext } from '../tasks/stage-context.js';
import type { EngineTool } from '../tools/tool.js';

export interface LoopModels {
  primary: ResolvedModel;
  fallback: ResolvedModel | undefined;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface AgentLoopOptions {
  context: StageContext;
  /** Resolved only when a turn actually needs a model, never on replay. */
  models: () => Promise<LoopModels>;
  instructions: string;
  messages: ModelMessage[];
  tools: readonly EngineTool[];
  maxTurns: number;
  onDelta(text: string): void;
  onActivity(activity: ToolActivity): void;
  /** Called once per model call, including calls whose turn is later lost to a crash. */
  onUsage(model: ResolvedModel, usage: TurnUsage): Promise<void>;
}

const Turn = z.object({
  responseMessages: z.array(modelMessageSchema),
  text: z.string(),
  toolCalls: z.array(
    z.object({ toolCallId: z.string(), toolName: z.string(), input: z.unknown() }),
  ),
  finishReason: z.string(),
});
type Turn = z.infer<typeof Turn>;

const ToolOutput = z.union([
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
type ToolOutput = z.infer<typeof ToolOutput>;

/**
 * The inner loop. The AI SDK agent makes one model call per turn (tools have no `execute`, so
 * it stops at tool calls); each turn is committed to the journal, then each tool call runs as
 * its own journaled step. A crash resumes at the first uncommitted turn or tool call.
 */
export async function runAgentLoop(options: AgentLoopOptions): Promise<{ text: string }> {
  const { context, tools } = options;
  const byName = new Map(tools.map((engineTool) => [engineTool.name, engineTool]));
  const toolSet: ToolSet = Object.fromEntries(
    tools.map((engineTool) => [
      engineTool.name,
      tool({ description: engineTool.description, inputSchema: engineTool.input }),
    ]),
  );
  const messages = [...options.messages];
  let models: LoopModels | undefined;
  const lazyModels = async () => {
    models ??= await options.models();
    return models;
  };

  for (let turnNumber = 0; turnNumber < options.maxTurns; turnNumber++) {
    const turn = await context.step(`turn:${turnNumber}`, Turn, () =>
      callModel(options, lazyModels, toolSet, messages),
    );
    messages.push(...turn.responseMessages);
    if (turn.toolCalls.length === 0) return { text: turn.text };

    const results: ModelMessage = { role: 'tool', content: [] };
    for (const call of turn.toolCalls) {
      const engineTool = byName.get(call.toolName);
      const parsed = engineTool?.input.safeParse(call.input);
      const label =
        engineTool && parsed?.success ? engineTool.label(parsed.data) : `Using ${call.toolName}`;
      const activity = {
        type: 'tool' as const,
        callId: call.toolCallId,
        tool: call.toolName,
        label,
      };
      options.onActivity({ ...activity, state: 'running' });
      const output = await context.step(
        `tool:${turnNumber}:${call.toolCallId}`,
        ToolOutput,
        async (): Promise<ToolOutput> => {
          if (!engineTool || !parsed) return { ok: false, error: `Unknown tool ${call.toolName}` };
          if (!parsed.success)
            return { ok: false, error: `Invalid input: ${parsed.error.message}` };
          try {
            const value = await engineTool.run(parsed.data, {
              tenantId: context.task.tenantId,
              agentId: context.task.agentId,
              taskId: context.task.id,
              signal: context.signal,
            });
            return { ok: true, value: value ?? null };
          } catch (error) {
            context.signal.throwIfAborted();
            return { ok: false, error: error instanceof Error ? error.message : 'Tool failed' };
          }
        },
      );
      options.onActivity({ ...activity, state: output.ok ? 'done' : 'failed' });
      results.content.push({
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: output.ok
          ? { type: 'json', value: JSON.parse(JSON.stringify(output.value)) }
          : { type: 'error-text', value: output.error },
      });
    }
    messages.push(results);
  }
  throw new EscalationError(
    `Stopped after ${options.maxTurns} model turns without finishing. Continue, or change the request?`,
  );
}

async function callModel(
  options: AgentLoopOptions,
  models: () => Promise<LoopModels>,
  tools: ToolSet,
  messages: ModelMessage[],
): Promise<Turn> {
  const { primary, fallback } = await models();
  try {
    return await streamTurn(options, primary, tools, messages);
  } catch (error) {
    const failure = classify(error);
    if (failure.kind === 'aborted' || !fallback) throw toTaskError(failure, error);
    try {
      return await streamTurn(options, fallback, tools, messages);
    } catch (fallbackError) {
      throw toTaskError(classify(fallbackError), fallbackError);
    }
  }
}

async function streamTurn(
  options: AgentLoopOptions,
  model: ResolvedModel,
  tools: ToolSet,
  messages: ModelMessage[],
): Promise<Turn> {
  const agent = new ToolLoopAgent({
    model: model.model,
    instructions: options.instructions,
    tools,
    stopWhen: isStepCount(1),
    maxRetries: 2,
  });
  const result = await agent.stream({ messages, abortSignal: options.context.signal });
  for await (const part of result.fullStream) {
    if (part.type === 'text-delta') options.onDelta(part.text);
    else if (part.type === 'error') throw part.error;
  }
  const [responseMessages, text, toolCalls, finishReason, usage] = await Promise.all([
    result.responseMessages,
    result.text,
    result.toolCalls,
    result.finishReason,
    result.usage,
  ]);
  const turnUsage = { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 };
  await options.onUsage(model, turnUsage);
  return {
    responseMessages,
    text,
    toolCalls: toolCalls.map(({ toolCallId, toolName, input }) => ({
      toolCallId,
      toolName,
      input,
    })),
    finishReason,
  };
}

type Failure =
  | { kind: 'aborted' }
  | { kind: 'auth' }
  | { kind: 'transient'; retryAfterMs: number | undefined }
  | { kind: 'permanent' };

function classify(error: unknown): Failure {
  if (error instanceof Error && error.name === 'AbortError') return { kind: 'aborted' };
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (APICallError.isInstance(cause)) {
    if (cause.statusCode === 401 || cause.statusCode === 403) return { kind: 'auth' };
    if (cause.isRetryable) {
      const retryAfter = Number(cause.responseHeaders?.['retry-after']);
      return {
        kind: 'transient',
        retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
      };
    }
    return { kind: 'permanent' };
  }
  // Network failures surface as plain errors: treat them as transient.
  if (error instanceof TypeError) return { kind: 'transient', retryAfterMs: undefined };
  return { kind: 'permanent' };
}

function toTaskError(failure: Failure, error: unknown): Error {
  switch (failure.kind) {
    case 'aborted':
      return error instanceof Error ? error : new Error('Aborted');
    case 'auth':
      return new EscalationError('The model provider rejected the API key. Update it in Settings.');
    case 'transient':
      return new RetryableError('Model provider unavailable', failure.retryAfterMs, {
        cause: error,
      });
    case 'permanent':
      return error instanceof Error ? error : new Error('Model call failed');
  }
}
