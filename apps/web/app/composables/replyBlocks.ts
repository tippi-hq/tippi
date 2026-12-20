import type { ReplyStep, ToolStep } from '@tippi/protocol';

type Thought = Extract<ReplyStep, { type: 'thought' }>;
type Plan = Extract<ReplyStep, { type: 'plan' }>;

/** A piece of a reply as the chat shows it, in the order it happened. */
export type ReplyBlock =
  /** What the agent said, with the tool calls it made right after, folded under it. */
  | { kind: 'text'; key: string; text: string; steps: ToolStep[] }
  /** Tool calls with nothing said before them, such as at the start of a reply. */
  | { kind: 'tools'; key: string; steps: ToolStep[] }
  | { kind: 'thought'; key: string; step: Thought }
  | { kind: 'plan'; key: string; step: Plan };

/**
 * A reply's text and its own steps, in order: each step comes where the text stood when it
 * started. Steps under another step, such as a coding agent's run, are left to that step.
 */
export function replyBlocks(content: string, steps: readonly ReplyStep[]): ReplyBlock[] {
  const blocks: ReplyBlock[] = [];
  let from = 0;
  const own = steps
    .filter((step) => step.parentId === undefined)
    // Stable: steps at the same place keep the order they came in.
    .toSorted((a, b) => a.at - b.at);
  for (const step of own) {
    const at = Math.min(step.at, content.length);
    if (at > from) {
      addText(blocks, content.slice(from, at), `text-${from}`);
      from = at;
    }
    add(blocks, step);
  }
  addText(blocks, content.slice(from), `text-${from}`);
  return blocks;
}

/** The steps under one step, in the order they came: a coding agent's words among them. */
export function stepBlocks(steps: readonly ReplyStep[], parentId: string): ReplyBlock[] {
  const blocks: ReplyBlock[] = [];
  for (const step of steps) {
    if (step.parentId !== parentId) continue;
    if (step.type === 'text') addText(blocks, step.text, step.id);
    else add(blocks, step);
  }
  return blocks;
}

/** How many steps run under one step, nested ones included. */
export function countUnder(steps: readonly ReplyStep[], parentId: string): number {
  const under = (id: string | undefined) => id === parentId || id?.startsWith(`${parentId}/`);
  return steps.filter((step) => step.type === 'tool' && under(step.parentId)).length;
}

/**
 * While a reply streams, whether it is between steps: the latest message's steps all ended and
 * nothing streams after them, so nothing shows while the agent works out what to do next. A finished
 * thought or a plan may come last, as they don't part a message from its steps.
 */
export function waitingBetweenSteps(blocks: readonly ReplyBlock[]): boolean {
  const last = blocks.at(-1);
  if (!last) return true;
  if (last.kind === 'text' && last.steps.length === 0) return false;
  if (last.kind === 'thought' && last.step.endedAt === undefined) return false;
  const owner = blocks.findLast((block) => block.kind === 'text' || block.kind === 'tools');
  const tools = owner?.kind === 'text' || owner?.kind === 'tools' ? owner.steps : [];
  return tools.length > 0 && tools.every((step) => step.state !== 'running');
}

function add(blocks: ReplyBlock[], step: ReplyStep): void {
  if (step.type === 'tool') {
    // A thought or plan between turns doesn't part a message from the steps it led to.
    const owner = blocks.findLast((block) => block.kind === 'text' || block.kind === 'tools');
    if (owner?.kind === 'text' || owner?.kind === 'tools') owner.steps.push(step);
    else blocks.push({ kind: 'tools', key: step.id, steps: [step] });
  } else if (step.type === 'thought') blocks.push({ kind: 'thought', key: step.id, step });
  else if (step.type === 'plan') blocks.push({ kind: 'plan', key: step.id, step });
}

/** Blank text between steps doesn't part them. */
function addText(blocks: ReplyBlock[], text: string, key: string): void {
  if (text.trim()) blocks.push({ kind: 'text', key, text, steps: [] });
}
