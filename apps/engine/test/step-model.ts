import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

const finish = (unified: 'stop' | 'tool-calls') => ({
  type: 'finish' as const,
  finishReason: { unified, raw: undefined },
  usage,
});

/**
 * A model for playbook steps: answers "Did step N." for step N. At `toolSteps` it first calls
 * `send_note`, then answers once it sees the result. Records each step's prompt.
 */
export function stepModel(onCall?: (step: number) => void) {
  const seen = {
    toolSteps: [] as number[],
    /** Steps in the order the model was first asked to do them. */
    stepsSeen: [] as number[],
    prompts: [] as string[],
  };
  return Object.assign(seen, {
    model: new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const text = prompt
          .flatMap((message) => (message.role === 'user' ? message.content : []))
          .map((part) => (part.type === 'text' ? part.text : ''))
          .join('\n');
        const step = Number(/This is step (\d+) of/.exec(text)?.[1] ?? 0);
        const sawResult = prompt.some((message) => message.role === 'tool');
        onCall?.(step);
        if (!sawResult) {
          seen.stepsSeen.push(step);
          seen.prompts.push(text);
        }
        if (seen.toolSteps.includes(step) && !sawResult) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call' as const,
                  toolCallId: `call-${step}`,
                  toolName: 'send_note',
                  input: JSON.stringify({ text: `step ${step}` }),
                },
                finish('tool-calls'),
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start' as const, id: 't' },
              { type: 'text-delta' as const, id: 't', delta: `Did step ${step}.` },
              { type: 'text-end' as const, id: 't' },
              finish('stop'),
            ],
          }),
        };
      },
    }),
  });
}
