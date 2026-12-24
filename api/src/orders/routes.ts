import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { audit } from '../audit.js';
import { authed, requireRole } from '../auth/guard.js';
import type { OrderChannel } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import { newEnvelope } from '../messaging/envelope.js';
import { enqueue } from '../messaging/outbox.js';
import { topologyNames } from '../messaging/topology.js';
import { eventRoutingKey } from '../workflows/contract.js';
import { CLIENT_TIMELINE, paymentFields } from './client-view.js';

const Status = Type.Union(
  ['received', 'on_hold', 'processing', 'partially_shipped', 'shipped', 'cancelling', 'cancelled', 'return_expected', 'needs_attention'].map((s) =>
    Type.Literal(s),
  ),
);
const IdParams = Type.Object({ id: Type.String({ format: 'uuid' }) });


export const orderRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;
  const names = topologyNames(app.config.amqpPrefix, app.config.retryDelaysMs.length);
  const anyone = requireRole('admin', 'engineer', 'support', 'client');
  const staff = requireRole('admin', 'engineer', 'support');

  app.get(
    '/api/orders',
    {
      preHandler: anyone,
      schema: {
        tags: ['orders'],
        querystring: Type.Object({
          status: Type.Optional(Status),
          tenant: Type.Optional(Type.String({ format: 'uuid' })),
          channel: Type.Optional(Type.Union(['shopify', 'palengke', 'retailer', 'api'].map((c) => Type.Literal(c)))),
          q: Type.Optional(Type.String({ maxLength: 100 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
          before: Type.Optional(Type.String({ format: 'date-time' })),
        }),
      },
    },
    async (req) => {
      const { scope } = authed(req);
      const items = await withScope(db, scope, (tx) => {
        const f = req.query;
        let q = tx
          .selectFrom('orders')
          .innerJoin('tenants', 'tenants.id', 'orders.tenant_id')
          .select(['orders.id', 'orders.tenant_id as tenantId', 'tenants.name as tenantName', 'orders.channel', 'orders.channel_order_number as channelOrderNumber', 'orders.status', 'orders.hold_reason as holdReason', 'orders.total_minor as totalMinor', 'orders.received_at as receivedAt', 'orders.updated_at as updatedAt', ...(scope.kind === 'client' ? [] : (['orders.ship_by as shipBy', 'orders.ship_alert as shipAlert'] as const))])
          .orderBy('orders.received_at', 'desc')
          .limit(f.limit ?? 50);
        if (f.status) q = q.where('orders.status', '=', f.status as never);
        if (f.tenant) q = q.where('orders.tenant_id', '=', f.tenant);
        if (f.channel) q = q.where('orders.channel', '=', f.channel as OrderChannel);
        if (f.before) q = q.where('orders.received_at', '<', new Date(f.before));
        if (f.q?.trim()) {
          const like = `%${f.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
          q = q.where((eb) => eb.or([eb('orders.channel_order_number', 'ilike', like), eb('orders.channel_order_id', 'ilike', like)]));
        }
        return q.execute();
      });
      return { items };
    },
  );

  app.get('/api/orders/:id', { preHandler: anyone, schema: { tags: ['orders'], params: IdParams } }, async (req, reply) => {
    const { scope } = authed(req);
    const found = await withScope(db, scope, async (tx) => {
      const order = await tx.selectFrom('orders').selectAll().where('id', '=', req.params.id).executeTakeFirst();
      if (!order) return null;
      const run = await tx.selectFrom('workflow_runs').selectAll().where('subject_id', '=', order.id).where('type', '=', 'fulfillment').executeTakeFirst();
      const steps = run
        ? await tx.selectFrom('workflow_steps').select(['step', 'kind', 'attempt', 'status', 'started_at as startedAt', 'finished_at as finishedAt', 'error']).where('run_id', '=', run.id).orderBy('id').execute()
        : [];
      const timeline = await tx.selectFrom('order_timeline').select(['at', 'kind', 'message', 'detail']).where('order_id', '=', order.id).orderBy('id').execute();
      const tracking = await tx.selectFrom('tracking').select(['tracking_number as trackingNumber', 'shipment', 'status', 'events', 'updated_at as updatedAt']).where('order_id', '=', order.id).orderBy('shipment').execute();
      // Every message for this order, joined by correlation id (internal scopes only: RLS on
      // message_events lets clients see their tenant's rows, but they are internal detail).
      const messages =
        scope.kind === 'client'
          ? []
          : await tx.selectFrom('message_events').select(['at', 'type', 'event', 'queue', 'attempt', 'message_id as messageId', 'detail']).where('correlation_id', '=', order.id).orderBy('id').execute();
      return { order, run, steps, timeline, tracking, messages };
    });
    if (!found) return reply.code(404).send({ error: 'not_found' });
    const { order: o, run, steps, timeline, tracking, messages } = found;
    const client = scope.kind === 'client';
    const ctx = (run?.context ?? {}) as { shipments?: unknown[]; returnExpected?: boolean };
    return {
      id: o.id,
      tenantId: o.tenant_id,
      channel: o.channel,
      channelOrderId: o.channel_order_id,
      channelOrderNumber: o.channel_order_number,
      status: o.status,
      holdReason: o.hold_reason,
      customer: o.customer,
      shipTo: o.ship_to,
      lines: o.lines,
      totalMinor: o.total_minor,
      ...paymentFields(o),
      placedAt: o.placed_at,
      receivedAt: o.received_at,
      // Internal targets: the client portal does not show them.
      ...(client ? {} : { shipBy: o.ship_by, shipAlert: o.ship_alert }),
      tracking,
      // The client portal shows the brand's order and its progress, not Daloy's internals.
      ...(client
        ? { timeline: timeline.filter((t) => CLIENT_TIMELINE.has(t.kind)).map(({ detail: _d, ...t }) => t), steps: [], messages: [], run: null }
        : { timeline, steps, messages }),
      run: client ? null : run && {
        id: run.id,
        state: run.state,
        currentStep: run.current_step,
        holdReason: run.hold_reason,
        version: run.version,
        shipments: ctx.shipments ?? [],
        returnExpected: !!ctx.returnExpected,
      },
    };
  });

  app.post(
    '/api/orders/:id/cancel',
    { preHandler: staff, schema: { tags: ['orders'], params: IdParams, body: Type.Object({ reason: Type.Optional(Type.String({ maxLength: 500 })) }) } },
    async (req, reply) => {
      const { user, scope } = authed(req);
      const ok = await withScope(db, scope, async (tx) => {
        const o = await tx.selectFrom('orders').select(['id', 'tenant_id']).where('id', '=', req.params.id).executeTakeFirst();
        if (!o) return false;
        await enqueue(
          tx,
          { exchange: names.events, routingKey: eventRoutingKey('order.cancel_requested', o.tenant_id) },
          newEnvelope('order.cancel_requested', { orderId: o.id, source: 'staff', reason: req.body.reason }, { correlationId: o.id, tenantId: o.tenant_id }),
        );
        await audit(tx, { actorId: user.id, tenantId: o.tenant_id, action: 'order.cancel_requested', targetType: 'order', targetId: o.id, detail: { reason: req.body.reason } });
        return true;
      });
      return ok ? reply.code(202).send({ status: 'cancel_requested' }) : reply.code(404).send({ error: 'not_found' });
    },
  );

  app.post('/api/orders/:id/resume', { preHandler: staff, schema: { tags: ['orders'], params: IdParams } }, async (req, reply) => {
    const { user, scope } = authed(req);
    const r = await withScope(db, scope, async (tx) => {
      const run = await tx.selectFrom('workflow_runs').select(['id', 'tenant_id', 'state']).where('subject_id', '=', req.params.id).where('type', '=', 'fulfillment').executeTakeFirst();
      if (!run) return 404 as const;
      if (run.state !== 'held' && run.state !== 'failed') return 409 as const;
      await enqueue(
        tx,
        { exchange: names.events, routingKey: eventRoutingKey('workflow.resume', run.tenant_id) },
        newEnvelope('workflow.resume', { runId: run.id }, { correlationId: req.params.id, tenantId: run.tenant_id }),
      );
      await audit(tx, { actorId: user.id, tenantId: run.tenant_id, action: 'order.resumed', targetType: 'order', targetId: req.params.id });
      return 202 as const;
    });
    if (r === 404) return reply.code(404).send({ error: 'not_found' });
    if (r === 409) return reply.code(409).send({ error: 'not_held' });
    return reply.code(202).send({ status: 'resume_requested' });
  });
};
