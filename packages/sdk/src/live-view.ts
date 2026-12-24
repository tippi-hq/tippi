import {
  LIVE_VIEW_PATH,
  type LiveClientMessage,
  type LiveInput,
  LiveServerMessage,
} from '@tippi/protocol';
import { keepOpen, openLines } from './events.js';

export interface LiveViewOptions {
  /** The chat whose tabs to show. */
  sessionId: string;
  /** Engine origin; `ws(s)://` is derived from it. Defaults to the page's own origin. */
  baseUrl?: string;
  /** Uses this instead of a socket. Phone apps have no way to open one. */
  fetch?: typeof fetch;
  onMessage(message: LiveServerMessage): void;
  /** With `fetch`: some of what the user did never reached the page, or may not have. */
  onInputLost?(): void;
}

export interface LiveViewConnection {
  send(message: LiveClientMessage): void;
  close(): void;
}

/**
 * A chat's browser tabs and frames of the one shown (TP-301). The socket doesn't reconnect: the
 * project pane opens a new one when it shows the browser again.
 */
export function openLiveView(options: LiveViewOptions): LiveViewConnection {
  const base = new URL(options.baseUrl ?? globalThis.location.origin);
  const url = new URL(LIVE_VIEW_PATH, base);
  url.searchParams.set('session', options.sessionId);
  const receive = (text: string) => {
    const parsed = LiveServerMessage.safeParse(JSON.parse(text));
    if (parsed.success) options.onMessage(parsed.data);
  };
  if (options.fetch) return overRequests(options.fetch, url, receive, options);

  url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  socket.addEventListener('message', (message) => receive(String(message.data)));
  return {
    send: (message) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    },
    close: () => socket.close(),
  };
}

/** The same in an answer that never ends, and requests for what the user does (TP-334). */
function overRequests(
  read: typeof fetch,
  url: URL,
  receive: (text: string) => void,
  { sessionId, onInputLost }: LiveViewOptions,
): LiveViewConnection {
  const connect = () =>
    keepOpen((handlers) => openLines(read, url, handlers), {
      onOpen: () => {},
      onText: receive,
      onEnd: () => {},
    });
  let close = connect();
  const send = inputQueue(async (body) => {
    const path = `/v1/sessions/${sessionId}/browser/input`;
    const headers = { 'content-type': 'application/json' };
    const { ok } = await read(new URL(path, url), { method: 'POST', headers, body });
    return ok;
  }, onInputLost);
  return {
    send: (message) => {
      if (message.type === 'input') return send(message.tabId, message.input);
      url.searchParams.set('tab', message.tabId);
      close();
      close = connect();
    },
    close: () => close(),
  };
}

/** As many as the engine takes at once. */
const MOST_INPUTS = 100;

/**
 * Sends one request after the other, so that what the user does arrives in order. What was lost
 * isn't sent again, because it may have arrived, and neither is what was waiting behind it.
 */
function inputQueue(
  post: (body: string) => Promise<boolean>,
  onLost: () => void = () => {},
): (tabId: string, input: LiveInput) => void {
  let waiting: { tabId: string; input: LiveInput }[] = [];
  let isSending = false;

  const run = async () => {
    isSending = true;
    // A tap or a key is several steps, which go together.
    await Promise.resolve();
    for (let first = waiting[0]; first; first = waiting[0]) {
      const { tabId } = first;
      const other = waiting.findIndex((each) => each.tabId !== tabId);
      const batch = waiting.splice(0, Math.min(other === -1 ? waiting.length : other, MOST_INPUTS));
      const body = JSON.stringify({ tabId, inputs: batch.map(({ input }) => input) });
      if (await post(body).catch(() => false)) continue;
      waiting = [];
      onLost();
    }
    isSending = false;
  };
  return (tabId, input) => {
    const last = waiting.at(-1);
    const merged = last?.tabId === tabId ? merge(last.input, input) : undefined;
    if (merged) waiting.splice(-1, 1, { tabId, input: merged });
    else waiting.push({ tabId, input });
    if (!isSending) void run();
  };
}

/** One scroll that does the same as these two. A slow connection falls behind less. */
function merge(first: LiveInput, second: LiveInput): LiveInput | undefined {
  if (first.type !== 'mouse' || first.event !== 'wheel') return undefined;
  if (second.type !== 'mouse' || second.event !== 'wheel') return undefined;
  const deltaX = first.deltaX + second.deltaX;
  return { ...second, deltaX, deltaY: first.deltaY + second.deltaY };
}
