import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { MCP_PATH } from '../cli-agents/tool-grants.js';
import type { Engine } from '../engine.js';
import { appPreferences } from '../preferences.js';
import { appModule } from './app.module.js';
import { decide, SESSION_COOKIE } from './auth.js';
import { attachEventsSocket, requestFacts } from './events-socket.js';
import { staticUi } from './static-ui.js';

/**
 * The UI talks only to its own engine: no fonts, icons or scripts from anywhere else. The one
 * outside source is app logos from logo.dev, images only. Nuxt's small inline boot scripts need
 * 'unsafe-inline'.
 */
const UI_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://img.logo.dev",
  // Fonts inside a Word file being previewed.
  "font-src 'self' data:",
  // WebKit (the Mac and iOS shells) does not count ws: as 'self', so loopback sockets are named.
  "connect-src 'self' ws://127.0.0.1:* ws://localhost:*",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

/**
 * Where the page's color-mode script reads the theme before the first paint (nuxt.config.ts). Sent
 * with the page each time, from what the engine keeps, so it never opens in another one (TP-312).
 */
const THEME_COOKIE = 'tippi-theme';

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Build the HTTP server. `port` is the port it will listen on, needed for the Host check. */
export async function createServer(engine: Engine, port: number): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({ trustProxy: false, bodyLimit: 1024 * 1024 });
  const fastify = adapter.getInstance();
  fastify.addHook('onRequest', async (request, reply) => {
    const decision = decide(
      requestFacts(request.method, request.url, request.headers),
      engine.config.token,
      port,
    );
    if (decision.kind === 'deny') {
      await reply.code(decision.status).send({ error: decision.reason });
      return reply;
    }
    if (decision.kind === 'bootstrap') {
      await reply
        .header(
          'set-cookie',
          `${SESSION_COOKIE}=${engine.config.token}; HttpOnly; SameSite=Strict; Path=/`,
        )
        .redirect('/', 302);
      return reply;
    }
  });
  engine.listeningOn(port);
  // Uploads and file writes send raw bytes; only those routes accept large bodies.
  fastify.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES },
    (_request, body, done) => done(null, body),
  );
  // CLI agents reach the tools lent to them here; each request carries its own grant token.
  fastify.route({
    method: ['GET', 'POST', 'DELETE'],
    url: MCP_PATH,
    handler: async (request, reply) => {
      reply.hijack();
      await engine.grants.handle(request.raw, reply.raw, request.body);
    },
  });
  const serve = staticUi(engine.config.webDir);
  fastify.get('/*', async (request, reply) => {
    const path = new URL(request.url, 'http://local').pathname;
    const file = path.startsWith('/v1/') ? undefined : await serve(path);
    if (!file) return reply.code(404).send({ error: 'not found' });
    if (file.type.startsWith('text/html')) {
      const { theme } = await appPreferences(engine.db, engine.tenantId);
      reply.header('set-cookie', `${THEME_COOKIE}=${theme}; SameSite=Strict; Path=/`);
    }
    return reply
      .header('content-type', file.type)
      .header('cache-control', file.immutable ? 'public, max-age=31536000, immutable' : 'no-cache')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', UI_POLICY)
      .send(file.body);
  });
  const app = await NestFactory.create<NestFastifyApplication>(appModule(engine), adapter, {
    logger: ['error', 'warn'],
    abortOnError: false,
  });
  const detach = attachEventsSocket(fastify.server, engine, port);
  // Before the server closes, not after: closing waits for open sockets, so they go first.
  fastify.addHook('preClose', async () => detach());
  app.enableShutdownHooks();
  return app;
}
