import type { Attachment, Message } from '@tippi/protocol';
import { TippiApiError } from '@tippi/sdk';

/** A message on its way to the computer, or waiting for it to be back. */
export interface WaitingMessage {
  /** Goes with the message, so that the engine adds it only once however often it is sent. */
  id: string;
  sessionId: string;
  content: string;
  files: File[];
  /** What each of the files is called on its way, so that one cut off goes on where it was. */
  uploads: string[];
  /** Those of the files that the engine has already. */
  attachments: Attachment[];
  at: number;
  /** `unsure`: it was sent, but the answer was lost. `refused`: the engine won't take it. */
  state: 'waiting' | 'sending' | 'unsure' | 'refused';
  /** Why it was refused, or keeps failing. */
  problem?: string;
}

type OnSent = (message: Message, reply: Message) => void;

const RETRY_MS = 10_000;
/** After this many, the user hears of it. One lost message is nothing special. */
const TRIES = 3;
const inStore = pageStore('tippi-outbox', 'messages');
const waiting = shallowRef<WaitingMessage[]>([]);
const listeners = new Set<OnSent>();
/** How often each failed although the computer was there. */
const failures = new Map<string, number>();
let isSending = false;
/** Stops the uploads of the message that is on its way. */
let sendingNow: { id: string; stop: AbortController } | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function keep(message: WaitingMessage) {
  // Should the app end while it is being sent, nobody knows whether it arrived.
  const state = message.state === 'sending' ? 'unsure' : message.state;
  return inStore('readwrite', (store) => store.put({ ...message, state }, message.id));
}

/** Undefined if it was taken back in the meantime. */
async function change(message: WaitingMessage, by: Partial<WaitingMessage>) {
  if (!waiting.value.some((each) => each.id === message.id)) return undefined;
  const next = { ...message, ...by };
  waiting.value = waiting.value.map((each) => (each.id === message.id ? next : each));
  // The message itself is stored already, so a full phone is no reason not to send it.
  await keep(next).catch((error: unknown) => {
    console.warn('outbox.save_failed', errorMessage(error));
  });
  return next;
}

async function drop(id: string) {
  waiting.value = waiting.value.filter((message) => message.id !== id);
  failures.delete(id);
  if (sendingNow?.id === id) sendingNow.stop.abort();
  await inStore('readwrite', (store) => store.delete(id));
}

/** Drops what still waits for a chat that is gone. */
export async function dropWaiting(sessionId: string) {
  for (const { id } of waiting.value.filter((each) => each.sessionId === sessionId)) await drop(id);
}

/** Messages that a phone sends. Each waits here until the engine says that it has it. */
export function useOutbox() {
  const tippi = useTippi();
  const connected = useEngineConnected();
  const toast = useToast();

  async function send(message: WaitingMessage) {
    let current: WaitingMessage | undefined = message;
    const stop = new AbortController();
    sendingNow = { id: message.id, stop };
    for (const [index, file] of message.files.entries()) {
      const upload = message.uploads[index];
      if (index < message.attachments.length || !upload) continue;
      const { sessions } = tippi;
      const attached = await sessions.uploadInPieces(
        message.sessionId,
        file,
        file.name,
        upload,
        stop.signal,
      );
      current = await change(current, { attachments: [...current.attachments, attached] });
      if (!current) return;
    }
    current = await change(current, { state: 'sending' });
    if (!current) return;
    const { id, sessionId, content, attachments } = current;
    const sent = await tippi.sessions.send(sessionId, { content, attachments, sendId: id });
    for (const listener of listeners) listener(sent.message, sent.reply);
    await drop(id);
  }

  /** The chat was deleted while the phone was away. No screen shows it, so its text moves on. */
  async function moveToNewChat({ id, content, files }: WaitingMessage) {
    await addToDraft(NEW_CHAT_DRAFT, content, files);
    await drop(id);
    toast.add({
      title: 'That chat was deleted',
      description: 'The message you wrote for it is now in a new chat, not sent yet.',
      color: 'warning',
      duration: 0,
    });
  }

  /** Returns whether to try again later. */
  async function failed(id: string, error: unknown): Promise<boolean> {
    const message = waiting.value.find((each) => each.id === id);
    if (!message) return false;
    if (error instanceof TippiApiError && error.status === 404) {
      await moveToNewChat(message);
      return false;
    }
    // The chat is changing hands: it goes to the agent that takes over, once it has (CHAT-5).
    if (error instanceof TippiApiError && error.status === 423) {
      await change(message, { state: 'waiting' });
      return true;
    }
    const problem = errorMessage(error);
    if (!wasLost(error)) {
      await change(message, { state: 'refused', problem });
      return false;
    }
    console.warn('outbox.send_failed', problem);
    if (connected.value) failures.set(id, (failures.get(id) ?? 0) + 1);
    const state = message.state === 'sending' ? 'unsure' : message.state;
    const isStuck = (failures.get(id) ?? 0) >= TRIES;
    await change(message, { state, problem: isStuck ? problem : undefined });
    return true;
  }

  /** One after the other, so a chat's messages arrive in the order they were written. */
  async function sendAll() {
    clearTimeout(timer);
    if (isSending) return;
    isSending = true;
    /** Chats whose next message didn't get through. The others go on. */
    const stuck = new Set<string>();
    const next = () =>
      waiting.value.find((each) => each.state !== 'refused' && !stuck.has(each.sessionId));
    try {
      for (let message = next(); message && connected.value; message = next()) {
        try {
          await send(message);
        } catch (error) {
          if (await failed(message.id, error)) stuck.add(message.sessionId);
        }
      }
    } finally {
      isSending = false;
      if (stuck.size) timer = setTimeout(sendAll, RETRY_MS);
    }
  }

  async function add(message: Pick<WaitingMessage, 'sessionId' | 'content' | 'files'>) {
    const added: WaitingMessage = {
      ...message,
      id: crypto.randomUUID(),
      uploads: message.files.map(() => crypto.randomUUID()),
      attachments: [],
      at: Date.now(),
      state: 'waiting',
    };
    await keep(added);
    waiting.value = [...waiting.value, added];
    void sendAll();
  }

  /** Brings back what waited when the app was closed, and sends whenever there is a connection. */
  async function start() {
    watch(connected, (isConnected) => isConnected && sendAll());
    const kept = await inStore('readonly', (store) => store.getAll());
    const known = new Set(waiting.value.map((message) => message.id));
    const before = (Array.isArray(kept) ? (kept as WaitingMessage[]) : []).filter(
      (message) => !known.has(message.id),
    );
    waiting.value = [...before, ...waiting.value].sort((a, b) => a.at - b.at);
    void sendAll();
  }

  /** Called with each message that arrived, and the reply that it started. */
  function onSent(listener: OnSent) {
    listeners.add(listener);
    onScopeDispose(() => listeners.delete(listener));
  }

  return { waiting: shallowReadonly(waiting), add, drop, start, onSent };
}
