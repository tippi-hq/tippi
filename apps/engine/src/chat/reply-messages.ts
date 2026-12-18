import type { Attachment, JournalEntry, Message, ToolActivity } from '@tippi/protocol';
import { z } from 'zod';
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
/** A chat task's input: the message it answers, and the reply it writes. */
export const ChatInput = ReplyInput.extend({ messageId: z.string() });

/** The messages a chat task's reply is written in: its first, then one more after each approval. */
export function replyMessageIds(journal: readonly JournalEntry[], replyId: string): string[] {
  const ids = [replyId];
  for (let index = 1; ; index++) {
    const id = recordedStep(journal, 'work', `reply:${index}`, z.string());
    if (id === undefined) return ids;
    ids.push(id);
  }
}

/**
 * A reply is posted as one message per stretch of work between approvals, so what the agent
 * wrote before an approval card stays above it and what it does once the user decides comes
 * below. The agent loop parks at an approval and starts the next stretch on waking, after the turn
 * it parked at (recorded in the journal). A CLI agent waits inside its run and moves on with
 * `next()`. Earlier turns replay on waking; their text and tools belong to earlier messages.
 */
export class ReplyMessages {
  #index: number;
  #id: string;
  /** The loop's first turn in this stretch; a CLI agent reports no turns. */
  readonly #firstTurn: number;
  #turn = 0;
  #turns = new Map<number, string>();
  #streamed = '';
  #final = '';
  #activities = new Map<string, ToolActivity>();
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
    return replies;
  }

  /** The message this stretch writes to. */
  get id(): string {
    return this.#id;
  }

  /** How many tool calls this stretch showed. */
  get toolCalls(): number {
    return this.#activities.size;
  }

  turn(number: number, text: string): void {
    this.#turn = number;
    if (number >= this.#firstTurn && text) this.#turns.set(number, text);
  }

  delta(text: string): void {
    this.#streamed += text;
    this.#publish({ type: 'message.delta', messageId: this.#id, delta: text });
  }

  activity(activity: ToolActivity): void {
    if (this.#turn < this.#firstTurn) return;
    this.#activities.set(activity.callId, activity);
    this.#publish({ type: 'message.activity', messageId: this.#id, activity });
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
      this.#streamed = '';
      this.#activities.clear();
      this.#index++;
      this.#id = await this.#messageFor(this.#index);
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

  /** Write this stretch's text and tools to its message; `content` replaces the text. */
  async save(change: {
    content?: string;
    attachments?: Attachment[];
    status?: 'complete';
  }): Promise<void> {
    const { tenantId } = this.context.task;
    await transaction(this.deps.db, async (tx) => {
      // Parts the reply did not make, such as a scheduled run's header line, stay.
      const kept = (await this.deps.chat.getMessage(tenantId, this.#id, tx))?.parts.filter(
        (part) => part.type !== 'tool',
      );
      await this.deps.chat.updateMessage(tx, tenantId, this.#id, {
        content: change.content ?? this.#text(),
        parts: [...(kept ?? []), ...this.#activities.values()],
        ...(change.attachments && { attachments: change.attachments }),
        ...(change.status && { status: change.status }),
      });
    });
  }

  /** End this stretch. The calls still running are the ones waiting: their cards show them. */
  async #close(): Promise<void> {
    for (const [callId, activity] of this.#activities) {
      if (activity.state === 'running') this.#activities.delete(callId);
    }
    await this.save({ status: 'complete' });
  }

  /** Each loop turn's text, or what a CLI agent streamed. */
  #text(): string {
    if (this.#turns.size === 0) return this.#streamed || (this.#split ? '' : this.#final);
    return [...this.#turns.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, text]) => text)
      .join('\n\n');
  }

  #publish(
    event:
      | { type: 'message.delta'; messageId: string; delta: string }
      | { type: 'message.activity'; messageId: string; activity: ToolActivity },
  ): void {
    this.deps.events.emit({
      tenantId: this.context.task.tenantId,
      event: { ...event, sessionId: this.message.sessionId },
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
