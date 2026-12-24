import type { Attachment, JournalEntry, Message, ReplyStep } from '@tippi/protocol';
import { z } from 'zod';
import type { StepUpdate } from '../agents/steps.js';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import type { EngineEvents } from '../events.js';
import { newId } from '../ids.js';
import { recordedStep, type StageContext } from '../tasks/stage-context.js';
import type { ChatStore } from './chat-store.js';

export interface ReplyMessagesDeps {
  db: Db;
  events: EngineEvents;
  chat: ChatStore;
}

const parkedKey = (index: number) => `parked:${index}`;

/** Every task that writes a reply names the message it fills: a chat reply or a scheduled run. */
export const ReplyInput = z.object({ replyId: z.string() });
/**
 * A chat task's input: the message it answers, and the reply it writes. `assignedIn` is the marker
 * where that message had the chat assigned to this agent, which then reads all that came before it.
 */
export const ChatInput = ReplyInput.extend({
  messageId: z.string(),
  assignedIn: z.string().optional(),
});

/** The messages a chat task's reply is written in: its first, then one more after each approval. */
export function replyMessageIds(journal: readonly JournalEntry[], replyId: string): string[] {
  const ids = [replyId];
  for (let index = 1; ; index++) {
    const id = recordedStep(journal, 'work', `reply:${index}`, z.string());
    if (id === undefined) return ids;
    ids.push(id);
  }
}

/** How long a step's small changes, such as a thought's next words, wait to go out together. */
const BATCH_MS = 150;

/**
 * A reply is posted as one message per stretch of work between approvals, so what the agent
 * wrote before an approval card stays above it and what it does once the user decides comes
 * below. The agent loop parks at an approval and starts the next stretch on waking, after the turn
 * it parked at (recorded in the journal). A CLI agent waits inside its run and moves on with
 * `next()`. Earlier turns replay on waking; their text and steps belong to earlier messages.
 *
 * While a stretch is written, its text and steps live here: apps that open the chat read them as
 * they stand, then follow the live events, each numbered so a late one never undoes a newer read.
 */
export class ReplyMessages {
  #index: number;
  #id: string;
  /** The loop's first turn in this stretch; a CLI agent reports no turns. */
  readonly #firstTurn: number;
  #turn = 0;
  /** Each committed turn's text, by number. */
  #turns = new Map<number, string>();
  /** Turns whose text is in `#content` already, streamed or replayed. */
  #shown = new Set<number>();
  /** The text as the apps have it, in the order it came. Steps are placed by offsets into it. */
  #content = '';
  /** Whether text has streamed since the last turn ended. */
  #streaming = false;
  #final = '';
  #steps = new Map<string, ReplyStep>();
  #seq = 0;
  /** Step changes waiting to go out together. */
  #batch = new Map<string, ReplyStep>();
  #batchTimer: NodeJS.Timeout | undefined;
  /** Whether a CLI agent's run moved on to a later message: its final text then isn't this one's. */
  #split = false;
  /** A CLI agent's stretch ended at a held call, and the next isn't open yet. */
  #held = false;
  #changing: Promise<void> = Promise.resolve();

  private constructor(
    private readonly deps: ReplyMessagesDeps,
    private readonly context: StageContext,
    private readonly message: Message,
    private readonly replyId: string,
    index: number,
    firstTurn: number,
  ) {
    this.#index = index;
    this.#id = replyId;
    this.#firstTurn = firstTurn;
  }

  /** Resume the stretch the journal says this run is in. */
  static async open(
    deps: ReplyMessagesDeps,
    context: StageContext,
    message: Message,
    replyId: string,
  ): Promise<ReplyMessages> {
    let index = 0;
    let firstTurn = 0;
    for (;;) {
      const parkedAt = recordedStep(context.journal, 'work', parkedKey(index), z.number());
      if (parkedAt === undefined) break;
      firstTurn = parkedAt + 1;
      index++;
    }
    const replies = new ReplyMessages(deps, context, message, replyId, index, firstTurn);
    replies.#id = await replies.#messageFor(index);
    replies.#goLive();
    return replies;
  }

  /** The message this stretch writes to. */
  get id(): string {
    return this.#id;
  }

  /** How many tool calls this stretch showed. */
  get toolCalls(): number {
    return [...this.#steps.values()].filter((step) => step.type === 'tool').length;
  }

  /** A loop turn was committed. One replayed from the journal shows its text now. */
  turn(number: number, text: string): void {
    this.#turn = number;
    const streamed = this.#streaming;
    this.#streaming = false;
    if (number < this.#firstTurn || !text) return;
    this.#turns.set(number, text);
    if (!streamed && !this.#shown.has(number)) this.#append(this.#content ? `\n\n${text}` : text);
    this.#shown.add(number);
  }

  delta(text: string): void {
    // A new turn's text, or a CLI agent's first, starts its own paragraph.
    const separate = !this.#streaming && this.#content && !/^\s/.test(text);
    this.#streaming = true;
    this.#append(separate ? `\n\n${text}` : text);
  }

  /** A step started or changed. It stays where in the text it first came. */
  step(update: StepUpdate): void {
    if (this.#turn < this.#firstTurn) return;
    const before = this.#steps.get(update.id);
    // Built from a step of one type and its own place: still that type.
    const step = { ...update, at: before?.at ?? this.#content.length } as ReplyStep;
    this.#steps.set(step.id, step);
    if (!before || startedOrEnded(before, step)) {
      this.#batch.delete(step.id);
      this.#emit({ type: 'message.step', messageId: this.#id, step });
      return;
    }
    this.#batch.set(step.id, step);
    this.#batchTimer ??= setTimeout(() => this.#sendBatch(), BATCH_MS).unref();
  }

  /** The run's final text: the reply when nothing streamed, as when it replayed from the journal. */
  finish(text: string): void {
    this.#final = text;
  }

  /** The agent loop stopped for an approval at the current turn: this stretch is done. */
  async park(): Promise<void> {
    await this.context.step(parkedKey(this.#index), z.number(), async () => this.#turn);
    await this.#close();
  }

  /**
   * A CLI agent waits inside its run on a call: this stretch ends at its card, so the chat isn't
   * left streaming while the user decides.
   */
  hold(): Promise<void> {
    return this.#inTurn(async () => {
      if (this.#held) return;
      await this.#close();
      this.#held = true;
    });
  }

  /**
   * The CLI agent carries on after the user decided: what follows goes below the card. Calls held
   * side by side share the next message.
   */
  next(): Promise<void> {
    return this.#inTurn(async () => {
      if (!this.#held) return;
      this.#held = false;
      this.#split = true;
      this.#turns.clear();
      this.#shown.clear();
      this.#content = '';
      this.#streaming = false;
      this.#steps.clear();
      this.#index++;
      this.#id = await this.#messageFor(this.#index);
      this.#goLive();
    });
  }

  /** Messages a run before a crash moved on to, which this run didn't reach, stop as they were. */
  async stopLeftovers(): Promise<void> {
    const { tenantId } = this.context.task;
    for (const id of replyMessageIds(this.context.journal, this.replyId).slice(this.#index + 1)) {
      const message = await this.deps.chat.getMessage(tenantId, id);
      if (message?.status !== 'streaming') continue;
      await transaction(this.deps.db, (tx) =>
        this.deps.chat.updateMessage(tx, tenantId, id, { status: 'stopped' }),
      );
    }
  }

  /** Held calls start and end concurrently: their changes to the stretch run one at a time. */
  #inTurn(change: () => Promise<void>): Promise<void> {
    // Each caller hears its own failure; the next change runs either way.
    this.#changing = this.#changing.then(change, change);
    return this.#changing;
  }

  /** Write this stretch's text and steps to its message; `content` replaces the text. */
  async save(change: {
    content?: string;
    attachments?: Attachment[];
    status?: 'complete';
  }): Promise<void> {
    const { tenantId } = this.context.task;
    clearTimeout(this.#batchTimer);
    this.#batchTimer = undefined;
    this.#batch.clear();
    // From here the stored message is the one to read.
    this.deps.chat.live.delete(this.#id);
    await transaction(this.deps.db, (tx) =>
      this.deps.chat.updateMessage(tx, tenantId, this.#id, {
        content: change.content ?? this.#text(),
        steps: [...this.#steps.values()],
        ...(change.attachments && { attachments: change.attachments }),
        ...(change.status && { status: change.status }),
      }),
    );
  }

  /** End this stretch. The calls still running are the ones waiting: their cards show them. */
  async #close(): Promise<void> {
    for (const [id, step] of this.#steps) {
      if (step.type === 'tool' && step.state === 'running') this.#steps.delete(id);
    }
    await this.save({ status: 'complete' });
  }

  /** Each loop turn's text, or what a CLI agent streamed. */
  #text(): string {
    if (this.#turns.size === 0) return this.#content || (this.#split ? '' : this.#final);
    return [...this.#turns.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, text]) => text)
      .join('\n\n');
  }

  #append(text: string): void {
    this.#content += text;
    this.#emit({ type: 'message.delta', messageId: this.#id, delta: text });
  }

  #sendBatch(): void {
    this.#batchTimer = undefined;
    for (const step of this.#batch.values()) {
      this.#emit({ type: 'message.step', messageId: this.#id, step });
    }
    this.#batch.clear();
  }

  /** Apps opening the chat now read this stretch as it stands. */
  #goLive(): void {
    this.deps.chat.live.set(this.#id, () => ({
      content: this.#content,
      steps: [...this.#steps.values()],
      seq: this.#seq,
    }));
  }

  #emit(
    event:
      | { type: 'message.delta'; messageId: string; delta: string }
      | { type: 'message.step'; messageId: string; step: ReplyStep },
  ): void {
    this.#seq = this.deps.chat.live.next();
    this.deps.events.emit({
      tenantId: this.context.task.tenantId,
      event: { ...event, sessionId: this.message.sessionId, seq: this.#seq },
    });
  }

  /** The first stretch fills the reply; each later one gets its own message, once. */
  async #messageFor(index: number): Promise<string> {
    if (index === 0) return this.replyId;
    const { task } = this.context;
    const id = await this.context.step(`reply:${index}`, z.string(), async () => newId());
    await transaction(this.deps.db, async (tx) => {
      if (await this.deps.chat.getMessage(task.tenantId, id, tx)) return;
      await this.deps.chat.insertMessage(tx, {
        id,
        tenantId: task.tenantId,
        sessionId: this.message.sessionId,
        author: 'agent',
        agentId: task.agentId,
        taskId: task.id,
        replyTo: this.message.id,
        content: '',
        attachments: [],
        status: 'streaming',
        // Empty until it ends; ending is what makes the chat unread.
        quiet: true,
      });
    });
    return id;
  }
}

/** A tool call that finished or a thought that ended: worth showing at once. */
function startedOrEnded(before: ReplyStep, after: ReplyStep): boolean {
  if (before.type === 'tool' && after.type === 'tool') return before.state !== after.state;
  if (before.type === 'thought' && after.type === 'thought')
    return before.endedAt !== after.endedAt;
  return false;
}
