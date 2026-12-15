import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { sql } from 'kysely';
import { audit } from '../audit.js';
import { authed, requireRole } from '../auth/guard.js';
import { withScope } from '../db/scope.js';
import { generateApiKey } from '../public-api/keys.js';
import { resendDelivery } from '../webhooks/deliver.js';

const Uuid = Type.Object({ id: Type.String({ format: 'uuid' }) });
const DeliveryId = Type.Object({ id: Type.String({ pattern: '^[0-9]{1,18}$' }) });

/** Dashboard pages for brands' integrations: API keys (admin) and webhook subscriptions/deliveries. */
export const integrationRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;
  const anyone = requireRole('admin', 'engineer', 'support', 'client');
  const engineers = requireRole('admin', 'engineer');
  const admins = requireRole('admin');

  app.get('/api/api-keys', { preHandler: admins, schema: { tags: ['integrations'], querystring: Type.Object({ tenant: Type.Optional(Type.String({ format: 'uuid' })) }) } }, async (req) => {
    const { scope } = authed(req);
    const items = await withScope(db, scope, (tx) => {
      let q = tx
        .selectFrom('api_keys')
        .innerJoin('tenants', 'tenants.id', 'api_keys.tenant_id')
        .select(['api_keys.id', 'api_keys.tenant_id as tenantId', 'tenants.name as tenantName', 'api_keys.name', 'api_keys.prefix', 'api_keys.created_at as createdAt', 'api_keys.last_used_at as lastUsedAt', 'api_keys.revoked_at as revokedAt'])
        .orderBy('api_keys.created_at', 'desc');
      if (req.query.tenant) q = q.where('api_keys.tenant_id', '=', req.query.tenant);
      return q.execute();
    });
    return { items };
  });

  app.post(
    '/api/api-keys',
    { preHandler: admins, schema: { tags: ['integrations'], body: Type.Object({ tenantId: Type.String({ format: 'uuid' }), name: Type.String({ minLength: 1, maxLength: 100 }) }, { additionalProperties: false }) } },
    async (req, reply) => {
      const { user, scope } = authed(req);
      const k = generateApiKey();
      const row = await withScope(db, scope, async (tx) => {
        const tenant = await tx.selectFrom('tenants').select('id').where('id', '=', req.body.tenantId).executeTakeFirst();
        if (!tenant) return null;
        const r = await tx
          .insertInto('api_keys')
          .values({ tenant_id: tenant.id, name: req.body.name, prefix: k.prefix, key_hash: k.hash, created_by: user.id })
          .returning(['id', 'prefix'])
          .executeTakeFirstOrThrow();
        await audit(tx, { actorId: user.id, tenantId: tenant.id, action: 'api_key.created', targetType: 'api_key', targetId: r.id, detail: { name: req.body.name, prefix: r.prefix } });
        return r;
      });
      if (!row) return reply.code(404).send({ error: 'not_found' });
      // The only time the key is ever shown.
      return reply.code(201).send({ id: row.id, prefix: row.prefix, key: k.key });
    },
  );

  app.delete('/api/api-keys/:id', { preHandler: admins, schema: { tags: ['integrations'], params: Uuid } }, async (req, reply) => {
    const { user, scope } = authed(req);
    const ok = await withScope(db, scope, async (tx) => {
      const r = await tx.updateTable('api_keys').set({ revoked_at: new Date() }).where('id', '=', req.params.id).where('revoked_at', 'is', null).returning(['id', 'tenant_id']).executeTakeFirst();
      if (r) await audit(tx, { actorId: user.id, tenantId: r.tenant_id, action: 'api_key.revoked', targetType: 'api_key', targetId: r.id });
      return !!r;
    });
    return ok ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' });
  });

  app.get('/api/webhooks', { preHandler: anyone, schema: { tags: ['integrations'] } }, async (req) => {
    const { scope } = authed(req);
    const items = await withScope(db, scope, (tx) =>
      tx
        .selectFrom('webhook_subscriptions as s')
        .innerJoin('tenants as t', 't.id', 's.tenant_id')
        .select([
          's.id',
          's.tenant_id as tenantId',
          't.name as tenantName',
          's.url',
          's.events',
          's.enabled',
          's.disabled_reason as disabledReason',
          's.consecutive_failures as consecutiveFailures',
          's.description',
          's.created_at as createdAt',
        ])
        .select((eb) =>
          ['delivered', 'pending', 'failed'].map((st) =>
            eb
              .selectFrom('webhook_deliveries as d')
              .select(sql<number>`count(*)::int`.as('n'))
              .whereRef('d.subscription_id', '=', 's.id')
              .where('d.status', '=', st as never)
              .where('d.created_at', '>', sql<Date>`now() - interval '24 hours'`)
              .as(st),
          ),
        )
        .orderBy('t.name')
        .orderBy('s.created_at')
        .execute(),
    );
    return { items: items.map(({ delivered, pending, failed, ...s }) => ({ ...s, last24h: { delivered: delivered ?? 0, pending: pending ?? 0, failed: failed ?? 0 } })) };
  });

  app.get(
    '/api/webhooks/:id/deliveries',
    {
      preHandler: anyone,
      schema: {
        tags: ['integrations'],
        params: Uuid,
        querystring: Type.Object({
          status: Type.Optional(Type.Union([Type.Literal('pending'), Type.Literal('delivered'), Type.Literal('failed')])),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        }),
      },
    },
    async (req, reply) => {
      const { scope } = authed(req);
      const found = await withScope(db, scope, async (tx) => {
        const s = await tx.selectFrom('webhook_subscriptions').select('id').where('id', '=', req.params.id).executeTakeFirst();
        if (!s) return null;
        let q = tx
          .selectFrom('webhook_deliveries as d')
          .innerJoin('api_events as e', 'e.id', 'd.event_id')
          .select(['d.id', 'd.event_id as eventId', 'e.type as eventType', 'e.subject_id as orderId', 'd.status', 'd.attempts', 'd.last_status_code as lastStatusCode', 'd.last_error as lastError', 'd.next_attempt_at as nextAttemptAt', 'd.delivered_at as deliveredAt', 'd.created_at as createdAt'])
          .where('d.subscription_id', '=', s.id)
          .orderBy('d.id', 'desc')
          .limit(req.query.limit ?? 50);
        if (req.query.status) q = q.where('d.status', '=', req.query.status);
        return q.execute();
      });
      if (!found) return reply.code(404).send({ error: 'not_found' });
      return { items: found.map((d) => ({ ...d, id: String(d.id) })) };
    },
  );

  app.get('/api/webhook-deliveries/:id', { preHandler: anyone, schema: { tags: ['integrations'], params: DeliveryId } }, async (req, reply) => {
    const { scope } = authed(req);
    const found = await withScope(db, scope, async (tx) => {
      const d = await tx
        .selectFrom('webhook_deliveries as d')
        .innerJoin('api_events as e', 'e.id', 'd.event_id')
        .innerJoin('webhook_subscriptions as s', 's.id', 'd.subscription_id')
        .select(['d.id', 'd.status', 'd.attempts', 'd.next_attempt_at as nextAttemptAt', 'e.type as eventType', 'e.data as eventData', 's.url'])
        .where('d.id', '=', Number(req.params.id))
        .executeTakeFirst();
      if (!d) return null;
      const attempts = await tx
        .selectFrom('webhook_attempts')
        .select(['at', 'status_code as statusCode', 'error', 'duration_ms as durationMs', 'response_excerpt as responseExcerpt'])
        .where('delivery_id', '=', Number(req.params.id))
        .orderBy('id')
        .execute();
      return { ...d, id: String(d.id), attempts };
    });
    return found ?? reply.code(404).send({ error: 'not_found' });
  });

  app.post('/api/webhook-deliveries/:id/resend', { preHandler: anyone, schema: { tags: ['integrations'], params: DeliveryId } }, async (req, reply) => {
    const { user, scope } = authed(req);
    const r = await withScope(db, scope, async (tx) => {
      const res = await resendDelivery(tx, Number(req.params.id));
      if (res === 'queued') {
        const d = await tx.selectFrom('webhook_deliveries').select('tenant_id').where('id', '=', Number(req.params.id)).executeTakeFirstOrThrow();
        await audit(tx, { actorId: user.id, tenantId: d.tenant_id, action: 'webhook.resent', targetType: 'webhook_delivery', targetId: req.params.id });
      }
      return res;
    });
    if (r === 'not_found') return reply.code(404).send({ error: 'not_found' });
    if (r === 'subscription_disabled') return reply.code(409).send({ error: 'subscription_disabled' });
    return reply.code(202).send({ status: 'queued' });
  });

  app.post('/api/webhooks/:id/enable', { preHandler: engineers, schema: { tags: ['integrations'], params: Uuid } }, async (req, reply) => {
    const { user, scope } = authed(req);
    const r = await withScope(db, scope, async (tx) => {
      const s = await tx
        .updateTable('webhook_subscriptions')
        .set({ enabled: true, disabled_reason: null, consecutive_failures: 0, updated_at: new Date() })
        .where('id', '=', req.params.id)
        .returning(['id', 'tenant_id'])
        .executeTakeFirst();
      if (s) await audit(tx, { actorId: user.id, tenantId: s.tenant_id, action: 'webhook.enabled', targetType: 'webhook_subscription', targetId: s.id });
      return s;
    });
    return r ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' });
  });
};
