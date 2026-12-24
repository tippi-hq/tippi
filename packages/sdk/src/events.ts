import { ServerEvent } from '@tippi/protocol';

const MAX_RETRY_MS = 10_000;

export interface EventStreamOptions {
  /** Engine origin; `ws(s)://` is derived from it. Defaults to the page's own origin. */
  baseUrl?: string;
  /** Reads the events with this instead of a socket. Phone apps have no way to open one. */
  fetch?: typeof fetch;
  onEvent(event: ServerEvent): void;
  /** Connected or disconnected; after a reconnect, refetch anything shown. */
  onStatus?(connected: boolean): void;
}

export interface Handlers {
  onOpen(): void;
  onText(text: string): void;
  /** Once, however it ended. */
  onEnd(): void;
}

/**
 * Live engine events, reconnecting with backoff. Events are hints to refresh, never the source
 * of truth: anything missed while disconnected is read again over HTTP.
 */
export function subscribeEvents(options: EventStreamOptions): () => void {
  const url = new URL('/v1/events', options.baseUrl ?? globalThis.location.origin);
  return keepOpen(
    (handlers) =>
      options.fetch ? openLines(options.fetch, url, handlers) : openSocket(url, handlers),
    {
      onOpen: () => options.onStatus?.(true),
      onText: (text) => {
        const parsed = ServerEvent.safeParse(JSON.parse(text));
        if (parsed.success) options.onEvent(parsed.data);
      },
      onEnd: () => options.onStatus?.(false),
    },
  );
}

/** Opens a stream again whenever it ends, until the returned function is called. */
export function keepOpen(open: (handlers: Handlers) => () => void, told: Handlers): () => void {
  let retryMs = 500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let close: () => void = () => undefined;

  const connect = () => {
    clearTimeout(timer);
    timer = undefined;
    close = open({
      onOpen: () => {
        retryMs = 500;
        told.onOpen();
      },
      onText: told.onText,
      onEnd: () => {
        told.onEnd();
        if (closed) return;
        timer = setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
      },
    });
  };
  // A phone back on screen, or a computer just woken, doesn't wait out what is left of the pause.
  const page = globalThis.document;
  const onVisible = () => {
    if (page.visibilityState === 'visible' && timer !== undefined) connect();
  };
  page?.addEventListener('visibilitychange', onVisible);
  connect();

  return () => {
    closed = true;
    page?.removeEventListener('visibilitychange', onVisible);
    clearTimeout(timer);
    close();
  };
}

function openSocket(url: URL, handlers: Handlers): () => void {
  const address = new URL(url);
  address.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(address);
  socket.addEventListener('open', handlers.onOpen);
  socket.addEventListener('message', (message) => handlers.onText(String(message.data)));
  socket.addEventListener('close', handlers.onEnd);
  return () => socket.close();
}

/** One JSON object a line, in an answer that never ends by itself. */
export function openLines(read: typeof fetch, url: URL, handlers: Handlers): () => void {
  const wanted = new AbortController();
  const run = async () => {
    const { ok, body } = await read(url, { signal: wanted.signal });
    if (!ok || !body) return;
    handlers.onOpen();
    let rest = '';
    const decoder = new TextDecoder();
    // Not `for await`, which iPhones' web views can't do with a stream.
    const reader = body.getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const lines = (rest + decoder.decode(next.value, { stream: true })).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) handlers.onText(line);
    }
  };
  // However it ends, the next try follows, as with a socket.
  run().then(handlers.onEnd, handlers.onEnd);
  return () => wanted.abort();
}
