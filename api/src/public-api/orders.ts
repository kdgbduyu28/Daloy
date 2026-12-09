import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { sql } from 'kysely';
import { withScope } from '../db/scope.js';
import { clientOrderView, toSummary } from '../orders/client-view.js';
import { ApiError, apiCaller, SECURITY } from './common.js';
import { decodeCursor, encodeCursor } from './cursor.js';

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
    shipments: Type.Array(Type.Object({ shipment: Type.Integer(), trackingNumber: Type.String(), status: Type.String(), events: Type.Array(Type.Unknown()) })),
    timeline: Type.Array(Type.Object({ at: Type.String({ format: 'date-time' }), kind: Type.String(), message: Type.String() })),
  }),
]);
export const ErrorSchema = Type.Object({ error: Type.String(), message: Type.String() }, { additionalProperties: true });
const IdParams = Type.Object({ id: Type.String({ format: 'uuid' }) });

export const publicOrderRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const db = app.db;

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
