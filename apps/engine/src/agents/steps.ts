import type { ReplyStep } from '@tippi/protocol';
import { Screenshot, splitPageImages, type ToolOutput } from '../tools/run-tool.js';

type WithoutAt<Step> = Step extends unknown ? Omit<Step, 'at'> : never;

/** A step as whoever works on the reply reports it; the reply places it in its text. */
export type StepUpdate = WithoutAt<ReplyStep>;
export type ToolStepUpdate = Extract<StepUpdate, { type: 'tool' }>;

/** Reports a step of the reply: a new one, or a change to one already reported. */
export type OnStep = (step: StepUpdate) => void;

/** A tool's own steps go under its call, such as a coding agent's run under coding_agent. */
export function nestedUnder(callId: string, onStep: OnStep): OnStep {
  return (step) =>
    onStep({
      ...step,
      id: `${callId}/${step.id}`,
      parentId: step.parentId === undefined ? callId : `${callId}/${step.parentId}`,
    });
}

const MAX_LINES = 20;
const MAX_CHARS = 2000;
const MAX_LABEL = 200;

/** The first lines of a long text, such as a command: how it starts says what it is. */
export function head(text: string): string {
  const lines = text.slice(0, MAX_CHARS).split('\n');
  const kept = lines.slice(0, MAX_LINES).join('\n');
  const more = text.split('\n').length - kept.split('\n').length;
  if (more > 0) return `${kept}\n… ${more} more lines`;
  return text.length > MAX_CHARS ? `${kept}…` : kept;
}

/** The last lines of a long text, such as a command's output: how it ends says how it went. */
export function tail(text: string): string {
  const lines = text.slice(-MAX_CHARS).split('\n');
  const kept = lines.slice(-MAX_LINES).join('\n');
  const earlier = text.split('\n').length - kept.split('\n').length;
  if (earlier > 0) return `… ${earlier} earlier lines\n${kept}`;
  return text.length > MAX_CHARS ? `…${kept}` : kept;
}

/** What an engine tool returned, as its step shows it: text as it is, anything else as JSON. */
export function resultText(output: ToolOutput): string {
  if (!output.ok) return head(output.error);
  const value = splitPageImages(output.value)?.rest ?? output.value;
  if (Screenshot.safeParse(value).success) return 'A screenshot of the page';
  return head(typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? ''));
}

/** One line for a step, however long what it names. */
export function oneLine(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > MAX_LABEL ? `${line.slice(0, MAX_LABEL - 1)}…` : line;
}
