import type { SessionUpdate, ToolCallContent, ToolCallUpdate } from '@agentclientprotocol/sdk';
import type { ToolStep } from '@tippi/protocol';
import { head, type OnStep, oneLine, type StepUpdate, tail } from '../agents/steps.js';

type Thought = Extract<StepUpdate, { type: 'thought' }>;
type Tool = Extract<StepUpdate, { type: 'tool' }>;

/** How much of a command's output is kept while it runs: enough for its last lines. */
const OUTPUT_KEPT = 8000;

const KINDS: Record<string, ToolStep['kind']> = {
  read: 'read',
  edit: 'edit',
  delete: 'edit',
  move: 'edit',
  search: 'search',
  execute: 'execute',
  fetch: 'fetch',
};

/**
 * Turns a CLI agent's ACP updates into the reply's steps: its thoughts, plan and tool calls with
 * what went in and came out. Tool updates arrive in pieces, later ones often with only a status
 * or more output. What the agent says is text, not a step; its caller streams that.
 */
export class AcpSteps {
  readonly #tools = new Map<string, { step: Tool; output: string }>();
  #thought: Thought | undefined;
  #thoughts = 0;

  /** Paths under `folders` show relative to the first that holds them: where it works, then its project. */
  constructor(
    private readonly folders: readonly string[],
    private readonly onStep: OnStep,
  ) {}

  /** Report what the update changes. True when it starts a tool call. */
  update(update: SessionUpdate): boolean {
    if (update.sessionUpdate === 'agent_thought_chunk') {
      if (update.content.type === 'text' && update.content.text) this.#think(update.content.text);
      return false;
    }
    const kinds: readonly string[] = [
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'plan',
    ];
    if (kinds.includes(update.sessionUpdate)) this.endThought();
    if (update.sessionUpdate === 'plan') {
      this.onStep({
        type: 'plan',
        id: 'plan',
        entries: update.entries.map(({ content, status }) => ({
          content: this.#relative(content),
          status,
        })),
      });
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
      return false;
    }
    const started = !this.#tools.has(update.toolCallId);
    this.#tool(update);
    return started;
  }

  /** A thought ends when anything else comes, or the run does. */
  endThought(): void {
    if (!this.#thought) return;
    this.onStep({ ...this.#thought, endedAt: Date.now() });
    this.#thought = undefined;
  }

  #think(text: string): void {
    this.#thought ??= {
      type: 'thought',
      id: `thought-${++this.#thoughts}`,
      text: '',
      startedAt: Date.now(),
    };
    this.#thought.text += text;
    this.onStep(this.#thought);
  }

  #tool(update: ToolCallUpdate): void {
    const known = this.#tools.get(update.toolCallId);
    const status = update.status ?? 'in_progress';
    const step: Tool = {
      type: 'tool',
      id: update.toolCallId,
      tool: update.name ?? update.kind ?? known?.step.tool ?? 'tool',
      kind: KINDS[update.kind ?? ''] ?? known?.step.kind ?? 'other',
      label: update.title
        ? oneLine(this.#relative(update.title))
        : (known?.step.label ?? 'Working'),
      state: status === 'completed' ? 'done' : status === 'failed' ? 'failed' : 'running',
    };
    const input = inputOf(update) ?? known?.step.input;
    if (input) step.input = head(this.#relative(input));
    const lines = linesChanged(update.content) ?? known?.step.lines;
    if (lines) step.lines = lines;
    // Output comes whole in content or rawOutput, or a piece at a time from a running command.
    let output = outputOf(update.content) ?? rawOutputOf(update.rawOutput);
    if (output === undefined) {
      const piece = terminalPiece(update._meta);
      output = piece === undefined ? known?.output : `${known?.output ?? ''}${piece}`;
    }
    output = output?.slice(-OUTPUT_KEPT);
    if (output?.trim()) step.output = tail(this.#relative(output));
    this.#tools.set(update.toolCallId, { step, output: output ?? '' });
    this.onStep(step);
  }

  #relative(text: string): string {
    return this.folders.reduce(
      (shown, folder) => shown.replaceAll(`${folder}/`, '').replaceAll(folder, '.'),
      text,
    );
  }
}

/** What a call was asked to do: its command, otherwise the paths it touches, otherwise its input. */
function inputOf(update: ToolCallUpdate): string | undefined {
  const raw = update.rawInput;
  if (typeof raw === 'object' && raw !== null) {
    for (const key of ['command', 'CommandLine', 'cmd']) {
      const value: unknown = (raw as Record<string, unknown>)[key];
      if (typeof value === 'string') return value;
      if (Array.isArray(value) && value.every((part) => typeof part === 'string')) {
        return value.join(' ');
      }
    }
  }
  const paths = update.locations?.map((location) => location.path);
  if (paths?.length) return paths.join('\n');
  return raw === undefined || raw === null ? undefined : JSON.stringify(raw, null, 2);
}

function outputOf(content: ToolCallContent[] | null | undefined): string | undefined {
  const pieces = (content ?? []).flatMap((item) => {
    if (item.type === 'content' && item.content.type === 'text') return [item.content.text];
    if (item.type === 'diff') return [diffOf(item.oldText ?? '', item.newText)];
    return [];
  });
  return pieces.length ? pieces.join('\n') : undefined;
}

/** A change as the lines it took out and put in. */
function diffOf(before: string, after: string): string {
  const removed = before ? before.split('\n').map((line) => `- ${line}`) : [];
  return [...removed, ...after.split('\n').map((line) => `+ ${line}`)].join('\n');
}

/**
 * How many lines an edit put in and took out, leaving out those it repeats only to say where it
 * goes. Unknown when the agent doesn't say what was there before.
 */
function linesChanged(content: ToolCallContent[] | null | undefined): Tool['lines'] {
  const diffs = (content ?? []).filter((item) => item.type === 'diff');
  if (diffs.length === 0 || diffs.some((diff) => diff.oldText === undefined)) return undefined;
  const lines = { added: 0, removed: 0 };
  for (const { oldText, newText } of diffs) {
    const before = linesOf(oldText ?? '');
    const after = linesOf(newText);
    lines.added += countMissing(after, before);
    lines.removed += countMissing(before, after);
  }
  return lines;
}

const linesOf = (text: string) => (text ? text.replace(/\n$/, '').split('\n') : []);

/** How many of `lines` have no line of their own in `others`. */
function countMissing(lines: string[], others: string[]): number {
  const left = new Map<string, number>();
  for (const line of others) left.set(line, (left.get(line) ?? 0) + 1);
  return lines.filter((line) => {
    const count = left.get(line) ?? 0;
    left.set(line, count - 1);
    return count <= 0;
  }).length;
}

function rawOutputOf(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'output' in raw &&
    typeof raw.output === 'string'
  ) {
    return raw.output;
  }
  return undefined;
}

/** Codex sends a running command's output in pieces, in `_meta`. */
function terminalPiece(meta: ToolCallUpdate['_meta']): string | undefined {
  const delta = meta?.terminal_output_delta;
  return typeof delta === 'object' &&
    delta !== null &&
    'data' in delta &&
    typeof delta.data === 'string'
    ? delta.data
    : undefined;
}
