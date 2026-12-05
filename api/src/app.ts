import swagger from '@fastify/swagger';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { Config } from './config.js';
import { currentContext, normaliseCorrelationId, runWithContext } from './context.js';
import type { DB } from './db/schema.js';

export interface AppDeps {
  config: Config;
  db?: Kysely<DB>;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? (process.env.VITEST ? 'silent' : 'info'),
      mixin: () => {
        const ctx = currentContext();
        return ctx ? { correlationId: ctx.correlationId } : {};
      },
    },
    genReqId: (req) => normaliseCorrelationId(req.headers['x-correlation-id']),
  });

  // Every request runs inside a context carrying its correlation id, so logs,
  // outbox messages and audit rows created while handling it share the id.
  app.addHook('onRequest', (req, reply, done) => {
    reply.header('x-correlation-id', req.id);
    runWithContext({ correlationId: req.id }, done);
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Daloy API', version: '0.1.0' },
    },
  });

  app.get('/health', async () => ({ ok: true, commit: deps.config.commit }));

  return app;
}
