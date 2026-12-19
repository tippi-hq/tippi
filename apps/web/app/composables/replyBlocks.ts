import type { ReplyStep, ToolStep } from '@tippi/protocol';

type Thought = Extract<ReplyStep, { type: 'thought' }>;
type Plan = Extract<ReplyStep, { type: 'plan' }>;

/** A piece of a reply as the chat shows it, in the order it happened. */
export type ReplyBlock =
  | { kind: 'text'; key: string; text: string }
  /** Tool calls one after another, with nothing said between them. */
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

function add(blocks: ReplyBlock[], step: ReplyStep): void {
  const last = blocks.at(-1);
  if (step.type === 'tool') {
    if (last?.kind === 'tools') last.steps.push(step);
    else blocks.push({ kind: 'tools', key: step.id, steps: [step] });
  } else if (step.type === 'thought') blocks.push({ kind: 'thought', key: step.id, step });
  else if (step.type === 'plan') blocks.push({ kind: 'plan', key: step.id, step });
}

/** Blank text between steps doesn't part them. */
function addText(blocks: ReplyBlock[], text: string, key: string): void {
  if (text.trim()) blocks.push({ kind: 'text', key, text });
}
