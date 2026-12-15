import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { SimPluginOptions } from './index.js';

const Slug = Type.Object({ slug: Type.String({ pattern: '^[a-z0-9-]{1,50}$' }) });
const KEEP = 200;

/**
 * The demo brands' own webhook endpoints (other companies' systems, so a simulator). Records what
 * Daloy sends. `?status=500` makes it answer that status, to show retries and backoff in a demo.
 */
export const brandHookRoutes: FastifyPluginAsyncTypebox<SimPluginOptions> = async (app, { db }) => {
  // Keep the raw body: a receiver verifies the signature over the exact bytes it was sent.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.post(
    '/:slug',
    { schema: { hide: true, params: Slug, querystring: Type.Object({ status: Type.Optional(Type.Integer({ minimum: 200, maximum: 599 })) }) } },
    async (req, reply) => {
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.startsWith('daloy-') || k === 'content-type' || k === 'user-agent')) as Record<string, string>;
      await db.insertInto('sim.brand_inbox').values({ tenant_slug: req.params.slug, headers: JSON.stringify(headers), body: String(req.body ?? '') }).execute();
      await db
        .deleteFrom('sim.brand_inbox')
        .where('tenant_slug', '=', req.params.slug)
        .where('id', 'not in', (eb) => eb.selectFrom('sim.brand_inbox').select('id').where('tenant_slug', '=', req.params.slug).orderBy('id', 'desc').limit(KEEP))
        .execute();
      const status = req.query.status ?? 200;
      return reply.code(status).send(status < 300 ? { received: true } : { error: 'simulated failure' });
    },
  );

  app.get(
    '/:slug/inbox',
    { schema: { hide: true, params: Slug, querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: KEEP })) }) } },
    async (req) => {
      const rows = await db
        .selectFrom('sim.brand_inbox')
        .select(['id', 'headers', 'body', 'received_at'])
        .where('tenant_slug', '=', req.params.slug)
        .orderBy('id', 'desc')
        .limit(req.query.limit ?? 50)
        .execute();
      return { items: rows.map((r) => ({ id: r.id, headers: r.headers, body: r.body, receivedAt: r.received_at })) };
    },
  );
};
