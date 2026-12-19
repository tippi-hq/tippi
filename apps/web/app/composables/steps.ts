import type { ToolStep } from '@tippi/protocol';

export type StepState = ToolStep['state'] | 'stopped';

/** A step still running once its reply stopped streaming never finished: it was stopped or failed. */
export const stepState = (step: ToolStep, streaming: boolean): StepState =>
  step.state === 'running' && !streaming ? 'stopped' : step.state;

/**
 * A shell call labelled with its own command, as Claude Code's are: it reads as code and wraps
 * within the column. A label that describes the call instead ("Run npm test") stays a line of text.
 */
export function showsCommand(step: ToolStep): boolean {
  const label = step.label.replace(/…$/, '');
  return (
    step.kind === 'execute' && label !== '' && Boolean(step.input?.trimStart().startsWith(label))
  );
}
