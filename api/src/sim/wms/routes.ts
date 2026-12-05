import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sharedAccount } from '../accounts.js';
import { registerChaos } from '../chaos.js';
import { safeEqual } from '../signing.js';
import type { SimPluginOptions } from '../index.js';
import { cancelWmsOrder, createWmsOrder, labelWmsOrder, toWmsView, WmsError } from './store.js';

const Id = Type.Object({ id: Type.String({ format: 'uuid' }) });

function sendWmsError(reply: FastifyReply, err: unknown) {
  if (err instanceof WmsError) return reply.code(err.status).send({ error: err.code, ...err.extra });
  throw err;
}

/** Pantalan WMS (the 3PL's warehouse system) REST API simulator. */
export const wmsRoutes: FastifyPluginAsyncTypebox<SimPluginOptions> = async (app, opts) => {
  const { db, config } = opts;
  registerChaos(app, db, 'wms', () => null, opts.chaos);

  app.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    const account = await sharedAccount(db, 'wms');
    const key = req.headers['x-api-key'];
    if (typeof key !== 'string' || !safeEqual(key, account.credentials.apiKey!)) {
      return reply.code(401).send({ error: 'unauthorized', message: 'Send X-Api-Key' });
    }
  });

  app.post(
    '/orders',
    {
      schema: {
        hide: true,
        body: Type.Object({
          clientCode: Type.String({ minLength: 1, maxLength: 20 }),
          externalRef: Type.String({ minLength: 1, maxLength: 100 }),
          channelOrderNumber: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
          lines: Type.Array(
            Type.Object({ sku: Type.String({ minLength: 1, maxLength: 50 }), qty: Type.Integer({ minimum: 1, maximum: 1000 }) }, { additionalProperties: false }),
            { minItems: 1, maxItems: 50 },
          ),
          shipTo: Type.Record(Type.String(), Type.Unknown()),
        }),
      },
    },
    async (req, reply) => {
      try {
        const { order, created } = await createWmsOrder(db, req.body, req.simChaos, new Date(), config.speed);
        return reply.code(created ? 201 : 200).send(toWmsView(order));
      } catch (err) {
        return sendWmsError(reply, err);
      }
    },
  );

  app.get('/orders/:id', { schema: { hide: true, params: Id } }, async (req, reply) => {
    const o = await db.selectFrom('sim.wms_orders').selectAll().where('id', '=', req.params.id).executeTakeFirst();
    return o ? toWmsView(o) : reply.code(404).send({ error: 'not_found' });
  });

  app.post('/orders/:id/cancel', { schema: { hide: true, params: Id } }, async (req, reply) => {
    try {
      return toWmsView(await cancelWmsOrder(db, req.params.id, new Date()));
    } catch (err) {
      return sendWmsError(reply, err);
    }
  });

  app.post(
    '/orders/:id/label',
    {
      schema: {
        hide: true,
        params: Id,
        body: Type.Object({ trackingNumber: Type.String({ minLength: 1, maxLength: 64 }), labelUrl: Type.String({ minLength: 1, maxLength: 500 }) }),
      },
    },
    async (req, reply) => {
      try {
        return toWmsView(await labelWmsOrder(db, req.params.id, req.body, new Date(), config.speed));
      } catch (err) {
        return sendWmsError(reply, err);
      }
    },
  );

  app.get(
    '/inventory',
    { schema: { hide: true, querystring: Type.Object({ clientCode: Type.String({ minLength: 1, maxLength: 20 }) }) } },
    async (req) => {
      const rows = await db
        .selectFrom('sim.inventory')
        .selectAll()
        .where('client_code', '=', req.query.clientCode)
        .orderBy('warehouse_sku')
        .execute();
      return { items: rows.map((r) => ({ sku: r.warehouse_sku, onHand: r.on_hand, reserved: r.reserved, available: r.on_hand - r.reserved })) };
    },
  );
};
