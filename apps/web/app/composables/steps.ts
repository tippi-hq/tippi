import type { ToolStep } from '@tippi/protocol';

export type StepState = ToolStep['state'] | 'stopped';

/** A step still running once its reply stopped streaming never finished: it was stopped or failed. */
export const stepState = (step: ToolStep, streaming: boolean): StepState =>
  step.state === 'running' && !streaming ? 'stopped' : step.state;

/**
 * Whether a step shows what it did: as the user last left it, else open only while a run under it
 * works, so a run the user closed stays closed once it finishes.
 */
export const isStepOpen = (chosen: boolean | undefined, state: StepState, under: number): boolean =>
  chosen ?? (state === 'running' && under > 0);

/**
 * The steps a folded run still shows: those running now, and any the user opened, so output they
 * are reading stays when its step finishes. The rest wait behind the fold.
 */
export const foldedSteps = (
  steps: readonly ToolStep[],
  streaming: boolean,
  opened: (step: ToolStep) => boolean,
): ToolStep[] => steps.filter((step) => stepState(step, streaming) === 'running' || opened(step));

/** How many steps failed, flagged beside a folded message so a failure doesn't hide. */
export const failedCount = (steps: readonly ToolStep[]): number =>
  steps.filter((step) => step.state === 'failed').length;

const KIND_PHRASE: Record<ToolStep['kind'], (count: number) => string> = {
  execute: (count) => `ran ${count} ${count === 1 ? 'command' : 'commands'}`,
  read: (count) => `read ${count} ${count === 1 ? 'file' : 'files'}`,
  edit: (count) => `edited ${count} ${count === 1 ? 'file' : 'files'}`,
  search: (count) => `searched ${count === 1 ? 'once' : `${count} times`}`,
  fetch: (count) => `fetched ${count} ${count === 1 ? 'page' : 'pages'}`,
  other: (count) => `used ${count} ${count === 1 ? 'tool' : 'tools'}`,
};

/** One line for a run of steps, by what they did: "Ran 6 commands, read 2 files and edited 1 file". */
export function stepsSummary(steps: readonly ToolStep[]): string {
  const phrases = (Object.keys(KIND_PHRASE) as ToolStep['kind'][]).flatMap((kind) => {
    const count = steps.filter((step) => step.kind === kind).length;
    return count ? [KIND_PHRASE[kind](count)] : [];
  });
  const line =
    phrases.length > 1
      ? `${phrases.slice(0, -1).join(', ')} and ${phrases.at(-1)}`
      : (phrases[0] ?? '');
  return line.charAt(0).toUpperCase() + line.slice(1);
}

interface Verb {
  /** As coding agents write it in a label; tippi's own tools write `now`. */
  name: string;
  now: string;
  past: string;
}
const RUN: Verb = { name: 'Run', now: 'Running', past: 'Ran' };
const VERBS: Verb[] = [
  RUN,
  { name: 'Read', now: 'Reading', past: 'Read' },
  { name: 'Edit', now: 'Editing', past: 'Edited' },
  { name: 'Write', now: 'Writing', past: 'Wrote' },
  { name: 'Fetch', now: 'Fetching', past: 'Fetched' },
];

/**
 * A step as its line reads: a verb and, as code, the command, file or page it is about ("Ran" and
 * "npm test"). Only what the call was given counts as code: a label that describes the call
 * instead, such as "Run the tests", stays one line of text.
 */
export function stepLine(step: ToolStep, state: StepState): { text: string; code?: string } {
  const { label, input = '' } = step;
  const say = (verb: Verb, code: string) => ({
    text: state === 'running' ? verb.now : verb.past,
    code,
  });
  // Long ones are cut, and end in an ellipsis.
  const uncut = (text: string) => text.replace(/…$/, '');
  // Claude Code labels a shell call with the command itself.
  if (step.kind === 'execute' && uncut(label) && input.trimStart().startsWith(uncut(label))) {
    return say(RUN, label);
  }
  const [, word, code = ''] = /^(\w+) (.+)$/.exec(label) ?? [];
  const verb = VERBS.find(({ name, now }) => word === name || word === now);
  const given = uncut(code);
  // The input may be JSON, with the text's quotes escaped.
  const isGiven = [given, JSON.stringify(given).slice(1, -1)].some((text) => input.includes(text));
  return verb && given && isGiven ? say(verb, code) : { text: label };
}
