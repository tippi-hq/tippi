import { ServerEvent } from '@dotkin/protocol';

const MAX_RETRY_MS = 10_000;

export interface EventStreamOptions {
  /** Engine origin; `ws(s)://` is derived from it. Defaults to the page's own origin. */
  baseUrl?: string;
  onEvent(event: ServerEvent): void;
  /** Connected or disconnected; after a reconnect, refetch anything shown. */
  onStatus?(connected: boolean): void;
}

/**
 * Live engine events, reconnecting with backoff. Events are hints to refresh, never the source
 * of truth: anything missed while disconnected is read again over HTTP.
 */
export function subscribeEvents(options: EventStreamOptions): () => void {
  const base = new URL(options.baseUrl ?? globalThis.location.origin);
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = new URL('/v1/events', base);
  let socket: WebSocket | undefined;
  let retryMs = 500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const connect = () => {
    socket = new WebSocket(url);
    socket.addEventListener('open', () => {
      retryMs = 500;
      options.onStatus?.(true);
    });
    socket.addEventListener('message', (message) => {
      const parsed = ServerEvent.safeParse(JSON.parse(String(message.data)));
      if (parsed.success) options.onEvent(parsed.data);
    });
    socket.addEventListener('close', () => {
      options.onStatus?.(false);
      if (closed) return;
      timer = setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    });
  };
  connect();

  return () => {
    closed = true;
    clearTimeout(timer);
    socket?.close();
  };
}
