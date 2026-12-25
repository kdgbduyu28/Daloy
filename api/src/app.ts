import cookie from '@fastify/cookie';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { authRoutes } from './auth/routes.js';
import type { Config } from './config.js';
import { currentContext, normaliseCorrelationId, runWithContext } from './context.js';
import { deadLetterRoutes } from './dead-letters/routes.js';
import { orderRoutes } from './orders/routes.js';
import { hookRoutes } from './inbound/routes.js';
import { opsRoutes } from './ops/routes.js';
import { connectionActionRoutes } from './ops/connection-actions.js';
import { dashboardRoutes, type QueueDepth } from './ops/dashboard-routes.js';
import { mappingRoutes } from './mappings/routes.js';
import { integrationRoutes } from './ops/integration-routes.js';
import type { DB } from './db/schema.js';
import type { ChaosOptions } from './sim/chaos.js';
import { registerSimulators } from './sim/index.js';
import { publicApi } from './public-api/plugin.js';
import type { TriageModel } from './triage/model.js';
import { triageRoutes } from './triage/routes.js';
import { currentTraceId, endRequestSpan, startRequestSpan, withSpan } from './tracing.js';
import type { Span } from '@opentelemetry/api';

export interface AppDeps {
  config: Config;
  /** Optional only so the scaffold tests can run without a database. */
  db?: Kysely<DB>;
  /**
   * The simulators' own pool. Consumers hold a main-pool connection while they call a partner, so
   * an in-process simulator sharing that pool could wait for a connection that never frees.
   */
  simDb?: Kysely<DB>;
  /** Tests inject a random source and short timeouts for simulator chaos. */
  simChaos?: ChaosOptions;
  /** Clock for webhook timestamp checks (tests move simulated time). */
  now?: () => Date;
  /** Queue depths for the overview (main.ts reads them through the broker). */
  queueDepths?: () => Promise<QueueDepth[]>;
  /** Tests pass a fake model for failure triage; otherwise the settings decide. */
  triageModel?: TriageModel | null;
}

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    db: Kysely<DB>;
  }
  interface FastifyRequest {
    /** This request's trace span; null when the route is not traced. */
    span: Span | null;
  }
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? (process.env.VITEST ? 'silent' : 'info'),
      mixin: () => {
        const ctx = currentContext();
        const traceId = currentTraceId();
        return { ...(ctx ? { correlationId: ctx.correlationId } : {}), ...(traceId ? { traceId } : {}) };
      },
    },
    genReqId: (req) => normaliseCorrelationId(req.headers['x-correlation-id']),
    // Fastify's default strips unknown properties; reject them instead, so a typo is a 400.
    ajv: { customOptions: { removeAdditional: false } },
  }).withTypeProvider<TypeBoxTypeProvider>();

  app.decorate('config', deps.config);
  if (deps.db) app.decorate('db', deps.db);
  app.decorateRequest('user', null);
  app.decorateRequest('scope', null);
  app.decorateRequest('span', null);

  // Every request runs inside a context carrying its correlation id, so logs,
  // outbox messages and audit rows created while handling it share the id. Its trace span is
  // current in the same way, so messages it queues continue the trace.
  const inRequest = (req: Pick<FastifyRequest, 'id' | 'span'>, next: () => void) => runWithContext({ correlationId: req.id }, () => withSpan(req.span, next));
  app.addHook('onRequest', (req, reply, done) => {
    reply.header('x-correlation-id', req.id);
    req.span = startRequestSpan(req.method, req.routeOptions.url, req.id);
    inRequest(req, done);
  });
  // Again once the body is read: its last chunk arrives in the socket's async context, not ours.
  app.addHook('preValidation', (req, _reply, done) => inRequest(req, done));
  app.addHook('onResponse', async (req, reply) => {
    if (req.span) endRequestSpan(req.span, reply.statusCode);
  });

  // The published OpenAPI document covers the public /v1 API only; the dashboard's /api routes,
  // partner webhooks and simulators are internal.
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Daloy public API',
        version: '1.0.0',
        description: 'Orders, stock and webhooks for Pantalan Logistics client brands. See docs/api.md for idempotency, rate limits, errors, webhook signatures and versioning.',
      },
      servers: [{ url: '/' }],
      components: { securitySchemes: { apiKey: { type: 'http', scheme: 'bearer', description: 'A brand API key: "Authorization: Bearer dly_…"' } } },
    },
    transform: ({ schema, url }) => ({ schema: (url.startsWith('/v1') ? schema : { ...schema, hide: true }) as never, url }),
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(cookie, { secret: deps.config.sessionSecret });

  app.get('/health', async () => ({ ok: true, commit: deps.config.commit }));

  if (deps.db) {
    await app.register(authRoutes);
    await app.register(deadLetterRoutes);
    await app.register(triageRoutes, { model: deps.triageModel });
    await app.register(orderRoutes);
    app.decorate('queueDepths', deps.queueDepths ?? null);
    await app.register(opsRoutes);
    await app.register(dashboardRoutes);
    await app.register(connectionActionRoutes);
    await app.register(mappingRoutes);
    await app.register(integrationRoutes);
    await app.register(hookRoutes, { now: deps.now });
    await app.register(publicApi, { prefix: '/v1' });
    if (deps.config.sim.enabled) await registerSimulators(app, { db: deps.simDb ?? deps.db, config: deps.config.sim, chaos: deps.simChaos });
  }

  return app;
}
