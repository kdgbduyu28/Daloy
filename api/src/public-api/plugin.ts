import rateLimit from '@fastify/rate-limit';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyError } from 'fastify';
import { ApiError } from './common.js';
import { resolveApiKey } from './keys.js';
import { publicMeRoutes } from './me.js';
import { publicOrderRoutes } from './orders.js';
import { publicWebhookRoutes } from './webhooks.js';

const IDEMPOTENCY_KEY_MAX = 255;

/**
 * The public API, registered under /v1. Every request needs `Authorization: Bearer <key>` and runs
 * under the key's tenant (client row-level security). Errors always look like
 * `{ "error": "snake_case_code", "message": "…" }`.
 */
export const publicApi: FastifyPluginAsyncTypebox = async (app) => {
  app.decorateRequest('apiKey', null);

  app.setErrorHandler((err: FastifyError | ApiError, req, reply) => {
    if (err instanceof ApiError) return reply.code(err.status).send({ error: err.code, message: err.message, ...err.extra });
    if ((err as FastifyError).validation) return reply.code(400).send({ error: 'invalid_request', message: err.message });
    const status = (err as FastifyError).statusCode ?? 500;
    if (status === 429) return reply.code(429).send({ error: 'rate_limited', message: err.message });
    if (status === 415 || status === 413 || status === 400) {
      return reply.code(status).send({ error: status === 400 ? 'invalid_request' : status === 413 ? 'payload_too_large' : 'unsupported_media_type', message: err.message });
    }
    req.log.error({ err }, 'public API error');
    return reply.code(500).send({ error: 'internal_error', message: 'Something went wrong on our side. Retry, or contact support with the x-correlation-id header.' });
  });

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found', message: 'No such endpoint.' }));

  app.addHook('onRequest', async (req, reply) => {
    const auth = req.headers.authorization ?? '';
    const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const found = key ? await resolveApiKey(app.db, key) : null;
    if (!found) {
      return reply.code(401).send({ error: 'unauthorized', message: 'Send a valid API key as "Authorization: Bearer <key>".' });
    }
    req.apiKey = found;
    req.scope = { kind: 'apikey', keyId: found.id, tenantId: found.tenantId };
  });

  // Every POST must carry an Idempotency-Key, so a retried request never acts twice.
  app.addHook('preValidation', async (req) => {
    if (req.method !== 'POST') return;
    const k = req.headers['idempotency-key'];
    if (typeof k !== 'string' || !k.trim() || k.length > IDEMPOTENCY_KEY_MAX) {
      throw new ApiError(400, 'idempotency_key_required', `POST requests need an Idempotency-Key header (1 to ${IDEMPOTENCY_KEY_MAX} characters).`);
    }
  });

  // Counted per key after authentication, so unauthenticated noise cannot use up a brand's quota.
  await app.register(rateLimit, {
    global: true,
    hook: 'preHandler',
    max: app.config.publicApi.rateLimitPerMinute,
    timeWindow: '1 minute',
    keyGenerator: (req) => req.apiKey?.id ?? req.ip,
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      error: 'rate_limited',
      message: `Rate limit of ${ctx.max} requests per minute reached; retry in ${Math.ceil(ctx.ttl / 1000)} s.`,
    }),
  });

  await app.register(publicMeRoutes);
  await app.register(publicOrderRoutes);
  await app.register(publicWebhookRoutes);
};
