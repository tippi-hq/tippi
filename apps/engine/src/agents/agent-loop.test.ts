import { APICallError, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { IMAGE_LEFT_OUT, type MediaTaken } from '../chat/prompt.js';
import { SourceAuthError } from '../models/get-json.js';
import type { ResolvedModel } from '../models/model-store.js';
import { RetryableError } from '../queue/job.js';
import { ApprovalWait, EscalationError, type StageContext } from '../tasks/stage-context.js';
import type { StoredTask } from '../tasks/task-store.js';
import { defineTool } from '../tools/tool.js';
import { type AgentLoopOptions, journaledTurns, runAgentLoop } from './agent-loop.js';
import type { StepUpdate } from './steps.js';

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
    pass: 1,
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
  const resolved: ResolvedModel = { sourceId: 'source', kind: 'anthropic', modelId: 'm', model };
  return {
    context: contextWith(steps),
    model: async () => resolved,
    instructions: 'Be helpful.',
    messages: [{ role: 'user', content: 'What is 2 + 3?' }],
    media: 'all',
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
    onTurn: () => {},
    onStep: () => {},
    release: () => Promise.reject(new Error('unused')),
    onUsage: async () => {},
  };
}

const refusal = (statusCode: number) =>
  new APICallError({ message: 'No', url: 'https://zen.test', requestBodyValues: {}, statusCode });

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

  it.each([
    ['tries again later', new DOMException('Too slow', 'TimeoutError'), RetryableError],
    ['asks for a new key', new SourceAuthError('Zen'), EscalationError],
    ['asks for credit', refusal(402), EscalationError],
  ])('%s when the model can’t be reached', async (_, error, taskError) => {
    const options = loopOptions(new Map(), scriptedModel([]).model, { count: 0 });
    const model = () => Promise.reject(error);
    await expect(runAgentLoop({ ...options, model })).rejects.toMatchObject({
      taskError: expect.any(taskError),
    });
  });

  it('parks at a call awaiting approval, then gives the model its real result', async () => {
    const steps = new Map<string, unknown>();
    const runs = { count: 0 };
    const sendAndAdd: StreamPart[] = [
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'send', input: '{"to":"sam"}' },
      { type: 'tool-call', toolCallId: 'call-2', toolName: 'add', input: '{"a":2,"b":3}' },
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
    ];
    let decided = false;
    const withSend = (model: MockLanguageModelV4): AgentLoopOptions => {
      const options = loopOptions(steps, model, runs);
      const send = defineTool({
        name: 'send',
        group: 'web',
        description: 'Send a note',
        input: z.object({ to: z.string() }),
        label: ({ to }) => `Send a note to ${to}`,
        external: { actionType: 'note.send' },
        run: async () => ({}),
      });
      return {
        ...options,
        tools: [...options.tools, send],
        release: async () => {
          if (!decided) throw new ApprovalWait('approval-1');
          return { ok: true, value: { sent: 'note-7' } };
        },
      };
    };

    const first = scriptedModel([sendAndAdd]);
    await expect(runAgentLoop(withSend(first.model))).rejects.toThrow(ApprovalWait);
    // The turn's other call ran while the approval waited.
    expect(runs.count).toBe(1);

    decided = true;
    const second = scriptedModel([textTurn('Sent note-7.')]);
    const result = await runAgentLoop(withSend(second.model));
    expect(result.text).toBe('Sent note-7.');
    expect(runs.count).toBe(1);
    const results = JSON.stringify(second.model.doStreamCalls[0]?.prompt.at(-1));
    expect(results).toContain('note-7');
    expect(results).toContain('"sum":5');
  });

  it("reports each turn's text, its reasoning as a thought, and its tool calls with input and output", async () => {
    const reasoning: StreamPart[] = [
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', delta: 'Two plus three.' },
      { type: 'reasoning-end', id: 'r' },
    ];
    const thinkThenAdd: StreamPart[] = [
      ...reasoning,
      ...textTurn('Let me add.').slice(0, 3),
      ...toolCallTurn,
    ];
    const { model } = scriptedModel([thinkThenAdd, textTurn('It is 5.')]);
    const deltas: string[] = [];
    const turns: [number, string][] = [];
    const steps: StepUpdate[] = [];
    await runAgentLoop({
      ...loopOptions(new Map(), model, { count: 0 }),
      onDelta: (delta) => deltas.push(delta),
      onTurn: (number, text) => turns.push([number, text]),
      onStep: (step) => steps.push(structuredClone(step)),
    });
    expect(deltas).toEqual(['Let me add.', 'It is 5.']);
    expect(turns).toEqual([
      [0, 'Let me add.'],
      [1, 'It is 5.'],
    ]);
    const add = { type: 'tool', id: 'call-1', tool: 'add', kind: 'other', label: 'Adding 2 and 3' };
    expect(steps).toEqual([
      expect.objectContaining({ type: 'thought', id: 'thought:0', text: 'Two plus three.' }),
      expect.objectContaining({ type: 'thought', endedAt: expect.any(Number) }),
      { ...add, state: 'running', input: '{\n  "a": 2,\n  "b": 3\n}' },
      { ...add, state: 'done', input: '{\n  "a": 2,\n  "b": 3\n}', output: '{\n  "sum": 5\n}' },
    ]);
  });

  it('shows a screenshot to the model once, as an image, and a stand-in everywhere else', async () => {
    const look: StreamPart[] = [
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'look', input: '{}' },
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
    ];
    const { model } = scriptedModel([look, textTurn('A red page.')]);
    const steps = new Map<string, unknown>();
    const shown: StepUpdate[] = [];
    const options = loopOptions(steps, model, { count: 0 });
    await runAgentLoop({
      ...options,
      onStep: (step) => shown.push(structuredClone(step)),
      tools: [
        defineTool({
          name: 'look',
          group: 'browser',
          description: 'See the page',
          input: z.object({}),
          label: () => 'Looking at the page',
          run: async () => ({ screenshot: { mediaType: 'image/jpeg', data: 'AAAA' } }),
        }),
      ],
    });
    const result = model.doStreamCalls[1]?.prompt.at(-1);
    expect(result).toMatchObject({
      role: 'tool',
      content: [
        {
          output: {
            type: 'content',
            value: [{ type: 'file', mediaType: 'image/jpeg', data: { data: 'AAAA' } }],
          },
        },
      ],
    });
    // The chat shows a label, not the picture's bytes.
    expect(shown.at(-1)).toMatchObject({ state: 'done', output: 'A screenshot of the page' });

    // A later message replays the reply without the image.
    const journal = [...steps].map(([key, result], seq) => ({
      id: `entry-${seq}`,
      taskId: 'task',
      seq,
      kind: 'step',
      stage: 'work' as const,
      data: { key: `work#0:${key}`, result },
      createdAt: 0,
    }));
    const replayed = JSON.stringify(journaledTurns(journal));
    expect(replayed).toContain('A screenshot of the page was shown here');
    expect(replayed).not.toContain('AAAA');
  });

  /** A reply that reads a scan `reads` times, each with one page picture of `size` characters. */
  const readScans = async (media: MediaTaken, reads: number, size: number) => {
    const read = (id: number): StreamPart[] => [
      { type: 'tool-call', toolCallId: `call-${id}`, toolName: 'read', input: '{}' },
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
    ];
    const { model } = scriptedModel([
      ...Array.from({ length: reads }, (_, id) => read(id)),
      textTurn('Total 42.'),
    ]);
    const steps = new Map<string, unknown>();
    const shown: StepUpdate[] = [];
    let page = 0;
    await runAgentLoop({
      ...loopOptions(steps, model, { count: 0 }),
      media,
      onStep: (step) => shown.push(structuredClone(step)),
      tools: [
        defineTool({
          name: 'read',
          group: 'pdf',
          description: 'Read a scan',
          input: z.object({}),
          label: () => 'Reading scan.pdf',
          run: async () => ({
            path: 'uploads/scan.pdf',
            text: [{ page: ++page, text: '' }],
            pageImages: [{ page, mediaType: 'image/jpeg', data: 'A'.repeat(size) }],
          }),
        }),
      ],
    });
    return { prompt: model.doStreamCalls.at(-1)?.prompt ?? [], steps, shown };
  };

  it('shows scanned PDF pages to the model as images after the result, never as text', async () => {
    const { prompt, steps, shown } = await readScans('all', 1, 8);
    expect(JSON.stringify(prompt.at(-2))).not.toContain('AAAA');
    expect(prompt.at(-1)).toMatchObject({
      role: 'user',
      content: [
        { type: 'text', text: expect.stringContaining('uploads/scan.pdf') },
        { type: 'text', text: 'Page 1:' },
        { type: 'file', mediaType: 'image/jpeg', data: { data: 'AAAAAAAA' } },
      ],
    });
    expect(JSON.stringify(shown)).not.toContain('AAAA');

    const journal = [...steps].map(([key, result], seq) => ({
      id: `entry-${seq}`,
      taskId: 'task',
      seq,
      kind: 'step',
      stage: 'work' as const,
      data: { key: `work#0:${key}`, result },
      createdAt: 0,
    }));
    const replayed = JSON.stringify(journaledTurns(journal));
    expect(replayed).toContain('Read them again with read_pdf');
    expect(replayed).not.toContain('AAAA');
  });

  it('tells a model that takes no images why it can’t see a scanned page', async () => {
    const { prompt } = await readScans('none', 1, 8);
    expect(JSON.stringify(prompt)).not.toContain('AAAA');
    expect(JSON.stringify(prompt.at(-1))).toContain(IMAGE_LEFT_OUT);
  });

  it('sends only the latest scanned pages when they don’t all fit in a request', async () => {
    const { prompt } = await readScans('all', 3, 5 * 1024 * 1024);
    const pages = prompt.filter(({ role }) => role === 'user').slice(1);
    expect(
      pages.map(({ content }) => typeof content !== 'string' && content.map(({ type }) => type)),
    ).toEqual([['text'], ['text', 'text', 'file'], ['text', 'text', 'file']]);
  });
});
