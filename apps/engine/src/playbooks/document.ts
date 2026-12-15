import type { PlaybookStep } from '@dotkin/protocol';

const STEP = /^ {0,3}\d{1,3}[.)]\s+(.*)$/;
/** Unindented lines that start a new block (a heading or a bullet list) end the step above. */
const NEW_BLOCK = /^(#|[-*+]\s)/;
const CHECKPOINT = /^(?:\*\*|__)?checkpoint\s*:\s*(?:\*\*|__)?\s*/i;

/**
 * The steps of a playbook document (PB-2). A playbook is plain Markdown:
 *
 * - Its steps are the top-level numbered list items (`1. …` or `1) …`), in order. Indented lines
 *   under an item, and plain lines that run straight on from it, belong to that step.
 * - A step that starts with `Checkpoint:` is a checkpoint: the run asks the user's approval in
 *   the inbox, showing the output so far, and goes on only once they approve.
 * - Everything else (a heading, notes, preferences) is context: every step sees the whole
 *   document.
 */
export function parseSteps(document: string): PlaybookStep[] {
  const steps: string[][] = [];
  let current: string[] | undefined;
  let blank = false;
  for (const line of document.replace(/\r\n/g, '\n').split('\n')) {
    const step = STEP.exec(line);
    if (step) {
      current = [step[1] ?? ''];
      steps.push(current);
    } else if (!line.trim()) {
      blank = true;
      continue;
    } else if (current && (/^\s/.test(line) || (!blank && !NEW_BLOCK.test(line)))) {
      current.push(line.trim());
    } else {
      current = undefined;
    }
    blank = false;
  }
  return steps.map((lines) => {
    const text = lines.join('\n').trim();
    const checkpoint = CHECKPOINT.test(text);
    return { text: checkpoint ? text.replace(CHECKPOINT, '') : text, checkpoint };
  });
}
