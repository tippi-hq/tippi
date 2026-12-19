import type { ToolStep } from '@tippi/protocol';

export type StepState = ToolStep['state'] | 'stopped';

/** A step still running once its reply stopped streaming never finished: it was stopped or failed. */
export const stepState = (step: ToolStep, streaming: boolean): StepState =>
  step.state === 'running' && !streaming ? 'stopped' : step.state;
