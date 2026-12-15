import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Engine } from '../engine.js';
import { appModule } from './app.module.js';
import { decide, SESSION_COOKIE } from './auth.js';
import { attachEventsSocket, requestFacts } from './events-socket.js';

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
  const app = await NestFactory.create<NestFastifyApplication>(appModule(engine), adapter, {
    logger: ['error', 'warn'],
    abortOnError: false,
  });
  const detach = attachEventsSocket(fastify.server, engine, port);
  fastify.addHook('onClose', async () => detach());
  app.enableShutdownHooks();
  return app;
}
