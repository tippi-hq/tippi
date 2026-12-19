import type { Message, ReplyStep } from '@tippi/protocol';

interface LiveReply {
  content: string;
  steps: ReplyStep[];
  seq: number;
}

/**
 * Replies being written, as they stand now. A reply is stored when each stretch of it ends, so
 * an app that opens a chat mid-reply reads it from here, then follows its live events (CHAT-2).
 */
export class LiveReplies {
  readonly #replies = new Map<string, () => LiveReply>();
  /** Orders live events across every reply, so a copy read anew is never taken for an old one. */
  #seq = 0;

  next(): number {
    return ++this.#seq;
  }

  /** `read` gives the reply as it stands whenever an app asks. */
  set(messageId: string, read: () => LiveReply): void {
    this.#replies.set(messageId, read);
  }

  delete(messageId: string): void {
    this.#replies.delete(messageId);
  }

  /** The message as it stands: a reply still being written, with its text and steps so far. */
  current(message: Message): Message {
    const live = message.status === 'streaming' ? this.#replies.get(message.id) : undefined;
    return live ? { ...message, ...live() } : message;
  }
}
