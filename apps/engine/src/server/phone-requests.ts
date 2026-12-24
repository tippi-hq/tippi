import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { MCP_PATH } from '../cli-agents/tool-grants.js';
import type { Engine } from '../engine.js';
import { MAX_ANSWER_BYTES, type PhoneAnswer } from '../phones/link-requests.js';
import { EVENTS_PATH } from './events-socket.js';

type Fastify = ReturnType<ReturnType<NestFastifyApplication['getHttpAdapter']>['getInstance']>;

/** Which phone a request is from. Set on each, over anything the phone itself says. */
export const FROM_PHONE = 'x-tippi-phone';
/** All that a phone may say about a request. The rest is decided here. */
const ALLOWED_HEADERS = ['content-type', 'range'];
/**
 * A stolen phone could pair another, which would stay after the user unpairs it. Tool grants are
 * for the CLI agents on this computer.
 */
const NOT_FOR_PHONES = ['/v1/phones', MCP_PATH];
/** Larger files need another way to the phone. */
export const MAX_PHONE_FILE_BYTES = MAX_ANSWER_BYTES;
const KEEP_ALIVE_MS = 30_000;
/** A phone this far behind on events has gone, or will not catch up. */
const MAX_WAITING_CHARS = 1024 * 1024;

/**
 * Lets paired phones use the engine's own API, and load the web UI (RLY-6). Each request passes the
 * same checks as one from this computer, without going through its network.
 */
export function answerPhones(fastify: Fastify, engine: Engine, port: number): void {
  // By route, not by path: there are many ways to spell a path.
  fastify.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url ?? '';
    const isRefused = NOT_FOR_PHONES.some((path) => route === path || route.startsWith(`${path}/`));
    if (request.headers[FROM_PHONE] !== undefined && isRefused) {
      await reply.code(403).send({ error: 'Do this on your computer' });
      return reply;
    }
  });
  engine.phones.answerWith(async (request, signal) => {
    if (request.method === 'GET' && request.path === EVENTS_PATH) return liveEvents(engine, signal);
    const headers: Record<string, string> = {
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${engine.config.token}`,
      [FROM_PHONE]: request.phone,
    };
    for (const name of ALLOWED_HEADERS) {
      const value = request.headers[name];
      if (value !== undefined) headers[name] = value;
    }
    const response = await fastify.inject({
      method: request.method as 'GET',
      url: request.path,
      headers,
      ...(request.body.length > 0 && { payload: request.body }),
      payloadAsStream: true,
      signal,
    });
    return {
      status: response.statusCode,
      headers: forPhone(response.headers),
      body: response.stream(),
    };
  });
}

/** Cookies stay here: one of them could hold the key to this engine. */
function forPhone(headers: Record<string, unknown>): Record<string, string> {
  const kept = Object.entries(headers).filter(
    ([name, value]) => name !== 'set-cookie' && value != null,
  );
  return Object.fromEntries(kept.map(([name, value]) => [name, String(value)]));
}

/** The events that apps on this computer get from the socket, one JSON object a line. */
export const liveEvents: (engine: Engine, signal: AbortSignal) => PhoneAnswer = (
  engine,
  signal,
) => {
  let waiting = '';
  let isBehind = false;
  let wake: () => void = () => undefined;
  const unsubscribe = engine.events.subscribe(({ tenantId, event }) => {
    if (tenantId !== engine.tenantId) return;
    // The other phones are none of its business, as with `/v1/phones`.
    if (event.type === 'phones') return;
    waiting += `${JSON.stringify(event)}\n`;
    // Checked here, because a phone that takes nothing never asks for the next part either.
    if (waiting.length > MAX_WAITING_CHARS) {
      isBehind = true;
      waiting = '';
      unsubscribe();
    }
    wake();
  });
  signal.addEventListener('abort', () => {
    unsubscribe();
    wake();
  });
  async function* body() {
    while (!signal.aborted) {
      if (isBehind) throw new Error('The phone is too far behind');
      if (waiting === '') {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, KEEP_ALIVE_MS);
        });
        clearTimeout(timer);
      }
      if (isBehind) continue;
      const lines = waiting;
      waiting = '';
      if (!signal.aborted) yield Buffer.from(lines);
    }
  }
  const headers = { 'content-type': 'application/x-ndjson' };
  return { status: 200, headers, body: body(), isLive: true };
};
