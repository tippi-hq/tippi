import type { Message, ToolActivity } from '@tippi/protocol';

export type StepState = ToolActivity['state'] | 'stopped';

/** A step still running after its reply ended never finished: the reply was stopped or failed. */
export const stepState = (step: ToolActivity, reply: Message['status']): StepState =>
  step.state === 'running' && reply !== 'streaming' ? 'stopped' : step.state;

/**
 * A reply stores its steps only when it ends normally, so one that was stopped or failed comes
 * back without them. It keeps the steps the chat showed live, so they can show as unfinished.
 */
export function keepLiveSteps(stored: Message, live: Message | undefined): Message {
  const ended = stored.status === 'stopped' || stored.status === 'failed';
  const liveSteps = live?.parts.filter((part) => part.type === 'tool') ?? [];
  if (!ended || liveSteps.length === 0 || stored.parts.some((part) => part.type === 'tool')) {
    return stored;
  }
  return { ...stored, parts: [...stored.parts, ...liveSteps] };
}
