import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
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
 * Live events for apps on `/v1/events` (server → app only). The upgrade passes the same
 * Host, Origin and token checks as every API request.
 */
export function attachEventsSocket(server: Server, engine: Engine, port: number): () => void {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const facts = requestFacts('GET', request.url ?? '/', request.headers);
    const decision =
      facts.path === EVENTS_PATH && facts.queryToken === undefined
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
    sockets.handleUpgrade(request, socket, head, (client) => {
      const unsubscribe = engine.events.subscribe(({ tenantId, event }) => {
        if (tenantId === engine.tenantId) client.send(JSON.stringify(event));
      });
      let alive = true;
      client.on('pong', () => {
        alive = true;
      });
      const ping = setInterval(() => {
        if (!alive) return client.terminate();
        alive = false;
        client.ping();
      }, PING_MS);
      client.on('close', () => {
        clearInterval(ping);
        unsubscribe();
      });
    });
  };

  server.on('upgrade', onUpgrade);
  return () => {
    server.off('upgrade', onUpgrade);
    for (const client of sockets.clients) client.terminate();
    sockets.close();
  };
}
