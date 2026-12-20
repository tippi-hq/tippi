import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Id, LIVE_VIEW_PATH } from '@tippi/protocol';
import { type WebSocket, WebSocketServer } from 'ws';
import { liveView } from '../browser/live-view.js';
import type { Engine } from '../engine.js';
import { log } from '../log.js';
import { decide, type RequestFacts } from './auth.js';

export const EVENTS_PATH = '/v1/events';
const PING_MS = 30_000;

export function requestFacts(
  method: string,
  rawUrl: string,
  headers: IncomingMessage['headers'],
): RequestFacts {
  const url = new URL(rawUrl, 'http://local');
  return {
    method,
    path: url.pathname,
    host: headers.host,
    origin: headers.origin,
    authorization: headers.authorization,
    cookie: headers.cookie,
    queryToken: url.searchParams.get('token') ?? undefined,
  };
}

/**
 * Live events for apps on `/v1/events` (server → app only), and a chat's browser tabs on the live
 * view's socket. Each upgrade passes the same Host, Origin and token checks as every API request.
 */
export function attachEventsSocket(server: Server, engine: Engine, port: number): () => void {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  // Pasted text, the largest message the live view takes, is at most 10,000 characters.
  const liveSockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const facts = requestFacts('GET', request.url ?? '/', request.headers);
    const decision =
      (facts.path === EVENTS_PATH || facts.path === LIVE_VIEW_PATH) &&
      facts.queryToken === undefined
        ? decide(facts, engine.config.token, port)
        : { kind: 'deny' as const, status: 404, reason: 'path' };
    if (decision.kind !== 'allow') {
      const status = decision.kind === 'deny' ? decision.status : 400;
      log.warn('events.rejected', {
        reason: decision.kind === 'deny' ? decision.reason : 'bootstrap',
      });
      socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`);
      return;
    }
    if (facts.path === LIVE_VIEW_PATH) {
      void openLiveView(engine, liveSockets, request, socket, head);
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => {
      const unsubscribe = engine.events.subscribe(({ tenantId, event }) => {
        if (tenantId === engine.tenantId) client.send(JSON.stringify(event));
      });
      const stopPings = keepAlive(client);
      client.on('close', () => {
        stopPings();
        unsubscribe();
      });
    });
  };

  server.on('upgrade', onUpgrade);
  return () => {
    server.off('upgrade', onUpgrade);
    for (const each of [sockets, liveSockets]) {
      for (const client of each.clients) client.terminate();
      each.close();
    }
  };
}

/** A chat's tabs and the frames of the one shown, for `?session=<chat id>` (TP-301). */
async function openLiveView(
  engine: Engine,
  sockets: WebSocketServer,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://local');
  const sessionId = Id.safeParse(url.searchParams.get('session'));
  const session = sessionId.success
    ? await engine.chat.getSession(engine.tenantId, sessionId.data).catch(() => undefined)
    : undefined;
  if (!session) {
    socket.end('HTTP/1.1 404 Rejected\r\nConnection: close\r\n\r\n');
    return;
  }
  sockets.handleUpgrade(request, socket, head, (client) => {
    const view = liveView({
      browsers: engine.browser.browsers,
      projectId: session.projectId,
      sessionId: session.id,
      send: (message) =>
        new Promise((resolve, reject) =>
          client.send(JSON.stringify(message), (error) => (error ? reject(error) : resolve())),
        ),
      subscribe: (listener) =>
        engine.events.subscribe(({ tenantId, event }) => {
          if (tenantId === engine.tenantId) listener(event);
        }),
    });
    client.on('message', (data) => {
      view
        .receive(String(data))
        .catch((error: unknown) => log.warn('browser.live_input_failed', { error: String(error) }));
    });
    const stopPings = keepAlive(client);
    client.on('close', () => {
      stopPings();
      void view.close();
    });
  });
}

/** Ends a client that stops answering pings. Returns the function that stops pinging. */
function keepAlive(client: WebSocket): () => void {
  let alive = true;
  client.on('pong', () => {
    alive = true;
  });
  const ping = setInterval(() => {
    if (!alive) return client.terminate();
    alive = false;
    client.ping();
  }, PING_MS);
  return () => clearInterval(ping);
}
