import { LIVE_VIEW_PATH, type LiveClientMessage, LiveServerMessage } from '@tippi/protocol';

export interface LiveViewOptions {
  /** The chat whose tabs to show. */
  sessionId: string;
  /** Engine origin; `ws(s)://` is derived from it. Defaults to the page's own origin. */
  baseUrl?: string;
  onMessage(message: LiveServerMessage): void;
}

export interface LiveViewConnection {
  send(message: LiveClientMessage): void;
  close(): void;
}

/**
 * A chat's browser tabs and frames of the one shown (TP-301). It doesn't reconnect: the project
 * pane opens a new one when it shows the browser again.
 */
export function openLiveView(options: LiveViewOptions): LiveViewConnection {
  const base = new URL(options.baseUrl ?? globalThis.location.origin);
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = new URL(LIVE_VIEW_PATH, base);
  url.searchParams.set('session', options.sessionId);
  const socket = new WebSocket(url);
  socket.addEventListener('message', (message) => {
    const parsed = LiveServerMessage.safeParse(JSON.parse(String(message.data)));
    if (parsed.success) options.onMessage(parsed.data);
  });
  return {
    send: (message) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    },
    close: () => socket.close(),
  };
}
