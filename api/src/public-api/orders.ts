import { Type, type Static } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { sql } from 'kysely';
import { withScope } from '../db/scope.js';
import { clientOrderView, toSummary } from '../orders/client-view.js';
import { ApiError, apiCaller, SECURITY } from './common.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { withIdempotency } from './idempotency.js';
import { audit } from '../audit.js';
import { cancelOrder } from '../orders/cancel.js';
import { CanonicalOrderSchema, orderTotalMinor, type CanonicalOrder } from '../orders/canonical.js';
import { receiveOrder } from '../orders/intake.js';
import { topologyNames } from '../messaging/topology.js';

const STATUSES = ['received', 'on_hold', 'processing', 'partially_shipped', 'shipped', 'cancelling', 'cancelled', 'return_expected', 'needs_attention'];
const CHANNELS = ['shopify', 'palengke', 'retailer', 'api'];

const Summary = Type.Object({
  id: Type.String({ format: 'uuid' }),
  reference: Type.String(),
  channel: Type.String(),
  status: Type.String(),
  totalMinor: Type.Integer(),
  currency: Type.String(),
  placedAt: Type.String({ format: 'date-time' }),
  receivedAt: Type.String({ format: 'date-time' }),
  updatedAt: Type.String({ format: 'date-time' }),
});
export const OrderSchema = Type.Composite([
  Summary,
  Type.Object({
    lines: Type.Array(Type.Object({ sku: Type.String(), title: Type.Optional(Type.String()), qty: Type.Integer(), unitPriceMinor: Type.Integer() })),
    shipTo: Type.Record(Type.String(), Type.Unknown()),
    // Only on orders created with them.
    shippingFeeMinor: Type.Optional(Type.Integer()),
    otherFeesMinor: Type.Optional(Type.Integer()),
    discountMinor: Type.Optional(Type.Integer()),
    paymentMethod: Type.Optional(Type.String()),
    codAmountMinor: Type.Optional(Type.Integer()),
    deliveryNotes: Type.Optional(Type.String()),
    shipments: Type.Array(Type.Object({ shipment: Type.Integer(), carrier: Type.String(), trackingNumber: Type.String(), status: Type.String(), events: Type.Array(Type.Unknown()) })),
    timeline: Type.Array(Type.Object({ at: Type.String({ format: 'date-time' }), kind: Type.String(), message: Type.String() })),
  }),
]);
export const ErrorSchema = Type.Object({ error: Type.String(), message: Type.String() }, { additionalProperties: true });
const IdParams = Type.Object({ id: Type.String({ format: 'uuid' }) });

const Canon = CanonicalOrderSchema.properties;
export const CreateOrderBody = Type.Object(
  {
    reference: Type.String({ minLength: 1, maxLength: 100, description: 'Your own order number; unique per brand.' }),
    customer: Canon.customer,
    shipTo: Canon.shipTo,
    lines: Type.Array(
      Type.Object(
        {
          sku: Type.String({ minLength: 1, maxLength: 100, description: 'Warehouse SKU, as GET /v1/stock lists it.' }),
          qty: Type.Integer({ minimum: 1, maximum: 10_000 }),
          unitPriceMinor: Type.Integer({ minimum: 0, description: 'Price in centavos.' }),
          title: Type.Optional(Type.String({ maxLength: 300 })),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 100 },
    ),
    currency: Type.Literal('PHP'),
    shippingFeeMinor: Canon.shippingFeeMinor,
    otherFeesMinor: Canon.otherFeesMinor,
    discountMinor: Canon.discountMinor,
    paymentMethod: Canon.paymentMethod,
    codAmountMinor: Canon.codAmountMinor,
    deliveryNotes: Canon.deliveryNotes,
    placedAt: Type.Optional(Type.String({ format: 'date-time' })),
  },
  { additionalProperties: false },
);

/** The rules between the money fields, which the schema cannot say. */
function checkMoney(b: Static<typeof CreateOrderBody>) {
  const total = orderTotalMinor(b);
  if (total < 0) throw new ApiError(422, 'invalid_discount', 'discountMinor is more than the lines, shipping and fees together.');
  if (b.paymentMethod !== 'cod') {
    if (b.codAmountMinor !== undefined) throw new ApiError(422, 'invalid_cod_amount', 'codAmountMinor needs paymentMethod "cod".');
    return;
  }
  if (b.codAmountMinor === undefined) throw new ApiError(422, 'invalid_cod_amount', 'paymentMethod "cod" needs codAmountMinor.');
  if (b.codAmountMinor > total) throw new ApiError(422, 'invalid_cod_amount', `codAmountMinor is more than the order total (${total}).`);
}

export const publicOrderRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;
  const names = topologyNames(app.config.amqpPrefix, app.config.retryDelaysMs.length);

  app.post(
    '/orders',
    {
      schema: {
        tags: ['orders'],
        summary: 'Create a manual or B2B order',
        description: 'Requires an Idempotency-Key header. Lines name warehouse SKUs; unknown SKUs are refused before anything is stored.',
        security: SECURITY,
        headers: Type.Object({ 'idempotency-key': Type.String({ minLength: 1, maxLength: 255 }) }),
        body: CreateOrderBody,
        response: { 201: OrderSchema, 400: ErrorSchema, 409: ErrorSchema, 422: ErrorSchema },
      },
    },
    async (req, reply) => {
      const { keyId, tenantId } = apiCaller(req);
      const b = req.body;
      // Orders are written by Daloy, not by clients (RLS gives clients read access only), so this
      // runs as system with every row tied to the key's tenant explicitly.
      const r = await withScope(db, { kind: 'system' }, (tx) =>
        withIdempotency(tx, { tenantId, key: req.headers['idempotency-key'] as string, method: 'POST', path: '/v1/orders', body: b }, async () => {
          checkMoney(b);
          const skus = [...new Set(b.lines.map((l) => l.sku))];
          const known = await tx.selectFrom('inventory_levels').select('warehouse_sku').where('tenant_id', '=', tenantId).where('warehouse_sku', 'in', skus).execute();
          const unknown = skus.filter((s) => !known.some((k) => k.warehouse_sku === s));
          if (unknown.length) throw new ApiError(422, 'unknown_sku', `Unknown SKU(s): ${unknown.join(', ')}`, { skus: unknown });
          const order: CanonicalOrder = {
            channel: 'api',
            channelOrderId: b.reference,
            channelOrderNumber: b.reference,
            customer: b.customer,
            shipTo: b.shipTo,
            lines: b.lines.map((l) => ({ channelSku: l.sku, qty: l.qty, unitPriceMinor: l.unitPriceMinor, ...(l.title ? { title: l.title } : {}) })),
            currency: 'PHP',
            placedAt: b.placedAt ?? new Date().toISOString(),
            ...(b.shippingFeeMinor === undefined ? {} : { shippingFeeMinor: b.shippingFeeMinor }),
            ...(b.otherFeesMinor === undefined ? {} : { otherFeesMinor: b.otherFeesMinor }),
            ...(b.discountMinor === undefined ? {} : { discountMinor: b.discountMinor }),
            ...(b.paymentMethod === undefined ? {} : { paymentMethod: b.paymentMethod }),
            ...(b.codAmountMinor === undefined ? {} : { codAmountMinor: b.codAmountMinor }),
            ...(b.deliveryNotes?.trim() ? { deliveryNotes: b.deliveryNotes.trim() } : {}),
          };
          const got = await receiveOrder(tx, names, tenantId, order);
          if (!got.created) {
            throw new ApiError(409, 'duplicate_reference', `An order with reference ${b.reference} already exists.`, { orderId: got.orderId });
          }
          await audit(tx, { actorId: null, tenantId, action: 'order.created_via_api', targetType: 'order', targetId: got.orderId, detail: { apiKeyId: keyId } });
          return { status: 201, body: (await clientOrderView(tx, got.orderId))! };
        }),
      );
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status as 201).send(r.body);
    },
  );

  app.post(
    '/orders/:id/cancel',
    {
      schema: {
        tags: ['orders'],
        summary: 'Cancel an order that has not shipped',
        description:
          'Requires an Idempotency-Key header. 200: the order is cancelled. 202: Daloy is stopping it at the warehouse; order.cancelled follows, or order.shipped if the parcel had already left. 409 already_shipped: too late. Cancelling again is safe.',
        security: SECURITY,
        headers: Type.Object({ 'idempotency-key': Type.String({ minLength: 1, maxLength: 255 }) }),
        params: IdParams,
        // Null: the body may be left out.
        body: Type.Union([
          Type.Object({ reason: Type.Optional(Type.String({ maxLength: 200, description: 'Shown to warehouse staff. Leave personal data out.' })) }, { additionalProperties: false }),
          Type.Null(),
        ]),
        response: { 200: OrderSchema, 202: OrderSchema, 400: ErrorSchema, 404: ErrorSchema, 409: ErrorSchema, 422: ErrorSchema },
      },
    },
    async (req, reply) => {
      const { keyId, tenantId } = apiCaller(req);
      const { id } = req.params;
      // As system, like creating one; cancelOrder finds the order by the key's tenant.
      const r = await withScope(db, { kind: 'system' }, (tx) =>
        withIdempotency(tx, { tenantId, key: req.headers['idempotency-key'] as string, method: 'POST', path: `/v1/orders/${id}/cancel`, body: req.body ?? {} }, async () => {
          const c = await cancelOrder(tx, names, { tenantId, orderId: id, reason: req.body?.reason?.trim() || undefined });
          if (c.outcome === 'not_found') throw new ApiError(404, 'not_found', 'No order with that id.');
          if (c.outcome === 'already_shipped') {
            throw new ApiError(409, 'already_shipped', 'The order, or part of it, has already shipped, so it can no longer be cancelled.');
          }
          if (c.requested) await audit(tx, { actorId: null, tenantId, action: 'order.cancelled_via_api', targetType: 'order', targetId: id, detail: { apiKeyId: keyId } });
          return { status: c.outcome === 'cancelled' ? 200 : 202, body: (await clientOrderView(tx, id))! };
        }),
      );
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status as 200 | 202).send(r.body);
    },
  );

  app.get(
    '/orders',
    {
      schema: {
        tags: ['orders'],
        summary: 'List orders, newest first',
        security: SECURITY,
        querystring: Type.Object({
          status: Type.Optional(Type.Union(STATUSES.map((s) => Type.Literal(s)))),
          channel: Type.Optional(Type.Union(CHANNELS.map((c) => Type.Literal(c)))),
          reference: Type.Optional(Type.String({ maxLength: 100 })),
          updatedSince: Type.Optional(Type.String({ format: 'date-time' })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          cursor: Type.Optional(Type.String({ maxLength: 200 })),
        }),
        response: { 200: Type.Object({ data: Type.Array(Summary), nextCursor: Type.Union([Type.String(), Type.Null()]) }), 401: ErrorSchema },
      },
    },
    async (req) => {
      const { scope } = apiCaller(req);
      const f = req.query;
      const limit = f.limit ?? 50;
      const after = f.cursor ? decodeCursor(f.cursor) : null;
      if (f.cursor && !after) throw new ApiError(400, 'invalid_cursor', 'The cursor is not one this API returned.');
      const rows = await withScope(db, scope, (tx) => {
        let q = tx
          .selectFrom('orders')
          .select(['id', 'channel_order_number', 'channel', 'status', 'total_minor', 'currency', 'placed_at', 'received_at', 'updated_at'])
          // Full microsecond precision for the cursor (a JS Date would round to milliseconds).
          .select(sql<string>`received_at::text`.as('received_at_text'))
          .orderBy('received_at', 'desc')
          .orderBy('id', 'desc')
          .limit(limit + 1);
        if (f.status) q = q.where('status', '=', f.status as never);
        if (f.channel) q = q.where('channel', '=', f.channel as never);
        if (f.reference) q = q.where('channel_order_number', '=', f.reference);
        if (f.updatedSince) q = q.where('updated_at', '>=', new Date(f.updatedSince));
        if (after) {
          q = q.where((eb) =>
            eb.or([
              eb('received_at', '<', sql<Date>`${after.at}::timestamptz`),
              eb.and([eb('received_at', '=', sql<Date>`${after.at}::timestamptz`), eb('id', '<', after.id)]),
            ]),
          );
        }
        return q.execute();
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        data: page.map(toSummary),
        nextCursor: rows.length > limit && last ? encodeCursor({ at: last.received_at_text, id: last.id }) : null,
      };
    },
  );

  app.get(
    '/orders/:id',
    {
      schema: {
        tags: ['orders'],
        summary: 'One order with its shipments and timeline',
        security: SECURITY,
        params: IdParams,
        response: { 200: OrderSchema, 404: ErrorSchema },
      },
    },
    async (req) => {
      const { scope } = apiCaller(req);
      const order = await withScope(db, scope, (tx) => clientOrderView(tx, req.params.id));
      if (!order) throw new ApiError(404, 'not_found', 'No order with that id.');
      return order;
    },
  );

  app.get(
    '/stock',
    {
      schema: {
        tags: ['stock'],
        summary: 'Stock in the warehouse by SKU',
        security: SECURITY,
        querystring: Type.Object({ sku: Type.Optional(Type.String({ maxLength: 100 })) }),
        response: {
          200: Type.Object({ data: Type.Array(Type.Object({ sku: Type.String(), onHand: Type.Integer(), reserved: Type.Integer(), available: Type.Integer() })) }),
        },
      },
    },
    async (req) => {
      const { scope } = apiCaller(req);
      const rows = await withScope(db, scope, (tx) => {
        let q = tx.selectFrom('inventory_levels').select(['warehouse_sku', 'on_hand', 'reserved', 'safety_buffer']).orderBy('warehouse_sku');
        if (req.query.sku) q = q.where('warehouse_sku', '=', req.query.sku);
        return q.execute();
      });
      return {
        data: rows.map((r) => ({ sku: r.warehouse_sku, onHand: r.on_hand, reserved: r.reserved, available: Math.max(0, r.on_hand - r.reserved - r.safety_buffer) })),
      };
    },
  );
};
