import { randomBytes } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { sql } from 'kysely';
import { audit } from '../audit.js';
import { sealSecrets } from '../connections/crypto.js';
import type { Tx } from '../db/client.js';
import { withScope } from '../db/scope.js';
import { PUBLIC_EVENTS } from '../events/publish.js';
import { checkWebhookUrl } from '../webhooks/url-guard.js';
import { resendDelivery } from '../webhooks/deliver.js';
import { ApiError, apiCaller, SECURITY } from './common.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { withIdempotency } from './idempotency.js';
import { ErrorSchema } from './orders.js';

export const MAX_SUBSCRIPTIONS = 10;
const EVENT_DAYS = 30;

const EventName = Type.Union([...PUBLIC_EVENTS.map((e) => Type.Literal(e)), Type.Literal('*')]);
const Events = Type.Array(EventName, { minItems: 1, maxItems: 10, uniqueItems: true });
const IdParams = Type.Object({ id: Type.String({ format: 'uuid' }) });

const Subscription = Type.Object({
  id: Type.String({ format: 'uuid' }),
  url: Type.String(),
  events: Type.Array(Type.String()),
  enabled: Type.Boolean(),
  disabledReason: Type.Union([Type.String(), Type.Null()]),
  description: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String({ format: 'date-time' }),
  updatedAt: Type.String({ format: 'date-time' }),
});
const WithSecret = Type.Composite([Subscription, Type.Object({ secret: Type.String({ description: 'Shown only now. Verify Daloy-Signature with it.' }) })]);

const Delivery = Type.Object({
  id: Type.String(),
  eventId: Type.String({ format: 'uuid' }),
  eventType: Type.String(),
  status: Type.String(),
  attempts: Type.Integer(),
  lastStatusCode: Type.Union([Type.Integer(), Type.Null()]),
  lastError: Type.Union([Type.String(), Type.Null()]),
  nextAttemptAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  deliveredAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  createdAt: Type.String({ format: 'date-time' }),
});

type SubRow = {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  disabled_reason: string | null;
  description: string | null;
  created_at: Date;
  updated_at: Date;
};

const SUB_COLUMNS = ['id', 'url', 'events', 'enabled', 'disabled_reason', 'description', 'created_at', 'updated_at'] as const;

export const toSubscription = (r: SubRow) => ({
  id: r.id,
  url: r.url,
  events: r.events,
  enabled: r.enabled,
  disabledReason: r.disabled_reason,
  description: r.description,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

export const newWebhookSecret = () => 'whsec_' + randomBytes(32).toString('base64url');

export const publicWebhookRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;
  const allowPrivate = app.config.publicApi.webhookAllowPrivate;
  const key = app.config.secretsKey;

  const assertUrl = async (url: string) => {
    const r = await checkWebhookUrl(url, { allowPrivate });
    if (!r.ok) throw new ApiError(422, 'url_not_allowed', `Webhook URL not allowed: ${r.reason}.`);
  };
  const findSub = async (tx: Tx, id: string) => {
    const row = await tx.selectFrom('webhook_subscriptions').select(SUB_COLUMNS).where('id', '=', id).executeTakeFirst();
    if (!row) throw new ApiError(404, 'not_found', 'No webhook subscription with that id.');
    return row;
  };

  app.post(
    '/webhooks',
    {
      schema: {
        tags: ['webhooks'],
        summary: 'Subscribe an endpoint to events',
        security: SECURITY,
        headers: Type.Object({ 'idempotency-key': Type.String({ minLength: 1, maxLength: 255 }) }),
        body: Type.Object({ url: Type.String({ minLength: 1, maxLength: 2000 }), events: Events, description: Type.Optional(Type.String({ maxLength: 200 })) }, { additionalProperties: false }),
        response: { 201: WithSecret, 400: ErrorSchema, 422: ErrorSchema },
      },
    },
    async (req, reply) => {
      const { keyId, tenantId, scope } = apiCaller(req);
      await assertUrl(req.body.url);
      const r = await withScope(db, scope, (tx) =>
        withIdempotency(tx, { tenantId, key: req.headers['idempotency-key'] as string, method: 'POST', path: '/v1/webhooks', body: req.body }, async () => {
          // Serialise creates per tenant so two at once cannot both pass the limit.
          await sql`select pg_advisory_xact_lock(hashtext(${'webhooks:' + tenantId}))`.execute(tx);
          const { count } = await tx.selectFrom('webhook_subscriptions').select((eb) => eb.fn.countAll<string>().as('count')).executeTakeFirstOrThrow();
          if (Number(count) >= MAX_SUBSCRIPTIONS) {
            throw new ApiError(422, 'too_many_subscriptions', `A brand can have at most ${MAX_SUBSCRIPTIONS} webhook subscriptions.`);
          }
          const secret = newWebhookSecret();
          const row = await tx
            .insertInto('webhook_subscriptions')
            .values({
              tenant_id: tenantId,
              url: req.body.url,
              events: req.body.events,
              secret_sealed: sealSecrets(key, { secret }),
              description: req.body.description ?? null,
              updated_at: new Date(),
            })
            .returning(SUB_COLUMNS)
            .executeTakeFirstOrThrow();
          await audit(tx, { actorId: null, tenantId, action: 'webhook.created', targetType: 'webhook_subscription', targetId: row.id, detail: { apiKeyId: keyId, url: row.url } });
          return { status: 201, body: { ...toSubscription(row), secret } };
        }),
      );
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(201).send(r.body);
    },
  );

  app.get(
    '/webhooks',
    { schema: { tags: ['webhooks'], summary: 'List webhook subscriptions', security: SECURITY, response: { 200: Type.Object({ data: Type.Array(Subscription) }) } } },
    async (req) => {
      const { scope } = apiCaller(req);
      const rows = await withScope(db, scope, (tx) => tx.selectFrom('webhook_subscriptions').select(SUB_COLUMNS).orderBy('created_at').execute());
      return { data: rows.map(toSubscription) };
    },
  );

  app.get(
    '/webhooks/:id',
    { schema: { tags: ['webhooks'], summary: 'One webhook subscription', security: SECURITY, params: IdParams, response: { 200: Subscription, 404: ErrorSchema } } },
    async (req) => {
      const { scope } = apiCaller(req);
      return toSubscription(await withScope(db, scope, (tx) => findSub(tx, req.params.id)));
    },
  );

  app.patch(
    '/webhooks/:id',
    {
      schema: {
        tags: ['webhooks'],
        summary: 'Change a subscription (re-enabling clears its failure count)',
        security: SECURITY,
        params: IdParams,
        body: Type.Object(
          { url: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })), events: Type.Optional(Events), enabled: Type.Optional(Type.Boolean()), description: Type.Optional(Type.String({ maxLength: 200 })) },
          { additionalProperties: false, minProperties: 1 },
        ),
        response: { 200: Subscription, 404: ErrorSchema, 422: ErrorSchema },
      },
    },
    async (req) => {
      const { keyId, tenantId, scope } = apiCaller(req);
      const b = req.body;
      if (b.url) await assertUrl(b.url);
      const row = await withScope(db, scope, async (tx) => {
        const prev = await findSub(tx, req.params.id);
        const reenable = b.enabled === true && !prev.enabled;
        const updated = await tx
          .updateTable('webhook_subscriptions')
          .set({
            ...(b.url ? { url: b.url } : {}),
            ...(b.events ? { events: b.events } : {}),
            ...(b.description !== undefined ? { description: b.description } : {}),
            ...(b.enabled !== undefined ? { enabled: b.enabled, disabled_reason: b.enabled ? null : 'disabled by the brand' } : {}),
            ...(reenable ? { consecutive_failures: 0 } : {}),
            updated_at: new Date(),
          })
          .where('id', '=', prev.id)
          .returning(SUB_COLUMNS)
          .executeTakeFirstOrThrow();
        await audit(tx, { actorId: null, tenantId, action: 'webhook.updated', targetType: 'webhook_subscription', targetId: prev.id, detail: { apiKeyId: keyId, changed: Object.keys(b) } });
        return updated;
      });
      return toSubscription(row);
    },
  );

  app.delete(
    '/webhooks/:id',
    { schema: { tags: ['webhooks'], summary: 'Delete a subscription and its delivery history', security: SECURITY, params: IdParams, response: { 404: ErrorSchema } } },
    async (req, reply) => {
      const { keyId, tenantId, scope } = apiCaller(req);
      await withScope(db, scope, async (tx) => {
        const prev = await findSub(tx, req.params.id);
        await tx.deleteFrom('webhook_subscriptions').where('id', '=', prev.id).execute();
        await audit(tx, { actorId: null, tenantId, action: 'webhook.deleted', targetType: 'webhook_subscription', targetId: prev.id, detail: { apiKeyId: keyId, url: prev.url } });
      });
      return reply.code(204).send();
    },
  );

  app.post(
    '/webhooks/:id/rotate-secret',
    {
      schema: {
        tags: ['webhooks'],
        summary: 'Replace the signing secret',
        security: SECURITY,
        params: IdParams,
        headers: Type.Object({ 'idempotency-key': Type.String({ minLength: 1, maxLength: 255 }) }),
        response: { 200: Type.Object({ secret: Type.String() }), 404: ErrorSchema },
      },
    },
    async (req, reply) => {
      const { keyId, tenantId, scope } = apiCaller(req);
      const r = await withScope(db, scope, (tx) =>
        withIdempotency(tx, { tenantId, key: req.headers['idempotency-key'] as string, method: 'POST', path: `/v1/webhooks/${req.params.id}/rotate-secret`, body: {} }, async () => {
          const prev = await findSub(tx, req.params.id);
          const secret = newWebhookSecret();
          await tx.updateTable('webhook_subscriptions').set({ secret_sealed: sealSecrets(key, { secret }), updated_at: new Date() }).where('id', '=', prev.id).execute();
          await audit(tx, { actorId: null, tenantId, action: 'webhook.secret_rotated', targetType: 'webhook_subscription', targetId: prev.id, detail: { apiKeyId: keyId } });
          return { status: 200, body: { secret } };
        }),
      );
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return r.body;
    },
  );

  app.get(
    '/webhooks/:id/deliveries',
    {
      schema: {
        tags: ['webhooks'],
        summary: 'Deliveries to one subscription, newest first',
        security: SECURITY,
        params: IdParams,
        querystring: Type.Object({
          status: Type.Optional(Type.Union([Type.Literal('pending'), Type.Literal('delivered'), Type.Literal('failed')])),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          cursor: Type.Optional(Type.String({ maxLength: 200 })),
        }),
        response: { 200: Type.Object({ data: Type.Array(Delivery), nextCursor: Type.Union([Type.String(), Type.Null()]) }), 404: ErrorSchema },
      },
    },
    async (req) => {
      const { scope } = apiCaller(req);
      const limit = req.query.limit ?? 50;
      const after = req.query.cursor ? decodeCursor(req.query.cursor, 'int') : null;
      if (req.query.cursor && !after) throw new ApiError(400, 'invalid_cursor', 'The cursor is not one this API returned.');
      const rows = await withScope(db, scope, async (tx) => {
        await findSub(tx, req.params.id);
        let q = tx
          .selectFrom('webhook_deliveries as d')
          .innerJoin('api_events as e', 'e.id', 'd.event_id')
          .select(['d.id', 'd.event_id', 'e.type', 'd.status', 'd.attempts', 'd.last_status_code', 'd.last_error', 'd.next_attempt_at', 'd.delivered_at', 'd.created_at'])
          .select(sql<string>`d.created_at::text`.as('created_text'))
          .where('d.subscription_id', '=', req.params.id)
          .orderBy('d.created_at', 'desc')
          .orderBy('d.id', 'desc')
          .limit(limit + 1);
        if (req.query.status) q = q.where('d.status', '=', req.query.status);
        if (after) {
          q = q.where((eb) =>
            eb.or([
              eb('d.created_at', '<', sql<Date>`${after.at}::timestamptz`),
              eb.and([eb('d.created_at', '=', sql<Date>`${after.at}::timestamptz`), eb('d.id', '<', Number(after.id))]),
            ]),
          );
        }
        return q.execute();
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        data: page.map((d) => ({
          id: String(d.id),
          eventId: d.event_id,
          eventType: d.type,
          status: d.status,
          attempts: d.attempts,
          lastStatusCode: d.last_status_code,
          lastError: d.last_error,
          nextAttemptAt: d.status === 'pending' ? d.next_attempt_at.toISOString() : null,
          deliveredAt: d.delivered_at?.toISOString() ?? null,
          createdAt: d.created_at.toISOString(),
        })),
        nextCursor: rows.length > limit && last ? encodeCursor({ at: last.created_text, id: last.id }) : null,
      };
    },
  );

  app.post(
    '/webhook-deliveries/:id/resend',
    {
      schema: {
        tags: ['webhooks'],
        summary: 'Send a delivery again',
        security: SECURITY,
        params: Type.Object({ id: Type.String({ pattern: '^[0-9]{1,18}$' }) }),
        headers: Type.Object({ 'idempotency-key': Type.String({ minLength: 1, maxLength: 255 }) }),
        response: { 202: Type.Object({ status: Type.Literal('queued') }), 404: ErrorSchema, 409: ErrorSchema },
      },
    },
    async (req, reply) => {
      const { keyId, tenantId, scope } = apiCaller(req);
      const r = await withScope(db, scope, (tx) =>
        withIdempotency(tx, { tenantId, key: req.headers['idempotency-key'] as string, method: 'POST', path: `/v1/webhook-deliveries/${req.params.id}/resend`, body: {} }, async () => {
          const res = await resendDelivery(tx, Number(req.params.id));
          if (res === 'not_found') throw new ApiError(404, 'not_found', 'No delivery with that id.');
          if (res === 'subscription_disabled') throw new ApiError(409, 'subscription_disabled', 'Re-enable the subscription first (PATCH /v1/webhooks/:id with enabled: true).');
          await audit(tx, { actorId: null, tenantId, action: 'webhook.resent', targetType: 'webhook_delivery', targetId: req.params.id, detail: { apiKeyId: keyId } });
          return { status: 202, body: { status: 'queued' as const } };
        }),
      );
      return reply.code(202).send(r.body);
    },
  );

  app.get(
    '/events',
    {
      schema: {
        tags: ['webhooks'],
        summary: `Business events of the last ${EVENT_DAYS} days, newest first (catch up after an outage)`,
        security: SECURITY,
        querystring: Type.Object({
          type: Type.Optional(Type.Union(PUBLIC_EVENTS.map((e) => Type.Literal(e)))),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          cursor: Type.Optional(Type.String({ maxLength: 200 })),
        }),
        response: {
          200: Type.Object({
            data: Type.Array(Type.Object({ id: Type.String({ format: 'uuid' }), type: Type.String(), createdAt: Type.String({ format: 'date-time' }), data: Type.Record(Type.String(), Type.Unknown()) })),
            nextCursor: Type.Union([Type.String(), Type.Null()]),
          }),
        },
      },
    },
    async (req) => {
      const { scope } = apiCaller(req);
      const limit = req.query.limit ?? 50;
      const after = req.query.cursor ? decodeCursor(req.query.cursor) : null;
      if (req.query.cursor && !after) throw new ApiError(400, 'invalid_cursor', 'The cursor is not one this API returned.');
      const rows = await withScope(db, scope, (tx) => {
        let q = tx
          .selectFrom('api_events')
          .select(['id', 'type', 'created_at', 'data'])
          .select(sql<string>`created_at::text`.as('created_text'))
          .where('created_at', '>', new Date(Date.now() - EVENT_DAYS * 86_400_000))
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(limit + 1);
        if (req.query.type) q = q.where('type', '=', req.query.type);
        if (after) {
          q = q.where((eb) =>
            eb.or([
              eb('created_at', '<', sql<Date>`${after.at}::timestamptz`),
              eb.and([eb('created_at', '=', sql<Date>`${after.at}::timestamptz`), eb('id', '<', after.id)]),
            ]),
          );
        }
        return q.execute();
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        data: page.map((e) => ({ id: e.id, type: e.type, createdAt: e.created_at.toISOString(), data: e.data })),
        nextCursor: rows.length > limit && last ? encodeCursor({ at: last.created_text, id: last.id }) : null,
      };
    },
  );
};
