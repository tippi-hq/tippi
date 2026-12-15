import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ResolvedModel } from '../models/model-store.js';
import type { StageContext } from '../tasks/stage-context.js';
import type { StoredTask } from '../tasks/task-store.js';
import { defineTool } from '../tools/tool.js';
import { type AgentLoopOptions, runAgentLoop } from './agent-loop.js';

/** Stream parts the mock emits, derived so the test needs no provider-spec dependency. */
type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4['doStream']>>['stream'] extends ReadableStream<infer Part>
    ? Part
    : never;

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

const toolCallTurn: StreamPart[] = [
  { type: 'tool-call', toolCallId: 'call-1', toolName: 'add', input: '{"a":2,"b":3}' },
  { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
];
const textTurn = (text: string): StreamPart[] => [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: text },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
];

/** A model that plays scripted turns and counts its calls; `null` makes a turn fail. */
function scriptedModel(turns: (StreamPart[] | null)[]) {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const turn = turns[calls++];
      if (!turn) throw new Error('model unavailable');
      return { stream: simulateReadableStream({ chunks: turn }) };
    },
  });
  return { model, calls: () => calls };
}

/** Steps survive across runs, like the journal does across a crash. */
function contextWith(steps: Map<string, unknown>): StageContext {
  return {
    task: { id: 'task', tenantId: 'tenant', agentId: 'agent' } as StoredTask,
    stage: 'work',
    pass: 0,
    signal: new AbortController().signal,
    journal: [],
    step: async <T>(key: string, schema: z.ZodType<T>, fn: () => Promise<T>) => {
      if (steps.has(key)) return schema.parse(steps.get(key));
      const value = await fn();
      steps.set(key, JSON.parse(JSON.stringify(value)));
      return value;
    },
    effect: () => Promise.reject(new Error('unused')),
    note: async () => {},
    addUsage: () => {},
    spawnChild: () => Promise.reject(new Error('unused')),
  };
}

function loopOptions(
  steps: Map<string, unknown>,
  model: MockLanguageModelV4,
  runs: { count: number },
): AgentLoopOptions {
  const resolved: ResolvedModel = { alias: 'smart', kind: 'anthropic', modelId: 'm', model };
  return {
    context: contextWith(steps),
    models: async () => ({ primary: resolved, fallback: undefined }),
    instructions: 'Be helpful.',
    messages: [{ role: 'user', content: 'What is 2 + 3?' }],
    tools: [
      defineTool({
        name: 'add',
        group: 'math',
        description: 'Add two numbers',
        input: z.object({ a: z.number(), b: z.number() }),
        label: ({ a, b }) => `Adding ${a} and ${b}`,
        run: async ({ a, b }) => {
          runs.count++;
          return { sum: a + b };
        },
      }),
    ],
    maxTurns: 5,
    onDelta: () => {},
    onActivity: () => {},
    release: () => Promise.reject(new Error('unused')),
    onUsage: async () => {},
  };
}

describe('agent loop', () => {
  it('runs tool calls and feeds the results back to the model', async () => {
    const { model } = scriptedModel([toolCallTurn, textTurn('It is 5.')]);
    const runs = { count: 0 };
    const result = await runAgentLoop(loopOptions(new Map(), model, runs));
    expect(result.text).toBe('It is 5.');
    expect(runs.count).toBe(1);
    const lastPrompt = model.doStreamCalls[1]?.prompt ?? [];
    expect(JSON.stringify(lastPrompt.at(-1))).toContain('"sum":5');
  });

  it('resumes after a crash without repeating committed turns or tool calls', async () => {
    const steps = new Map<string, unknown>();
    const runs = { count: 0 };
    const first = scriptedModel([toolCallTurn, null]);
    await expect(runAgentLoop(loopOptions(steps, first.model, runs))).rejects.toThrow();
    expect(runs.count).toBe(1);

    const second = scriptedModel([textTurn('It is 5.')]);
    const result = await runAgentLoop(loopOptions(steps, second.model, runs));
    expect(result.text).toBe('It is 5.');
    expect(second.calls()).toBe(1);
    expect(runs.count).toBe(1);
  });
});
