import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sharedAccount } from '../accounts.js';
import { tenantForClientCode } from '../../demo/catalogue.js';
import { registerChaos } from '../chaos.js';
import { safeEqual } from '../signing.js';
import type { SimPluginOptions } from '../index.js';
import { createShipment, quote, toShipmentView, voidShipment } from './store.js';

const ClientCode = Type.String({ minLength: 1, maxLength: 20 });
const Parcel = Type.Object(
  {
    weightGrams: Type.Integer({ minimum: 1, maximum: 70_000 }),
    lengthCm: Type.Integer({ minimum: 1, maximum: 200 }),
    widthCm: Type.Integer({ minimum: 1, maximum: 200 }),
    heightCm: Type.Integer({ minimum: 1, maximum: 200 }),
  },
  { additionalProperties: false },
);
const ShipTo = Type.Object({
  name: Type.Optional(Type.String({ maxLength: 200 })),
  phone: Type.Optional(Type.String({ maxLength: 40 })),
  line1: Type.Optional(Type.String({ maxLength: 300 })),
  city: Type.String({ minLength: 1, maxLength: 100 }),
  province: Type.Optional(Type.String({ maxLength: 100 })),
  postalCode: Type.String({ pattern: '^[0-9]{4}$' }),
  country: Type.Optional(Type.Literal('PH')),
});
const Service = Type.Union([Type.Literal('STANDARD'), Type.Literal('EXPRESS')]);
const Tn = Type.Object({ tn: Type.String({ pattern: '^BX[0-9]{10}$' }) });

/** Bilis Express (fictional courier) REST API simulator. */
export const carrierRoutes: FastifyPluginAsyncTypebox<SimPluginOptions> = async (app, opts) => {
  const { db, config } = opts;
  registerChaos(app, db, 'carrier', () => null, opts.chaos);

  async function auth(req: FastifyRequest, reply: FastifyReply) {
    const account = await sharedAccount(db, 'carrier');
    const h = req.headers.authorization ?? '';
    if (!h.startsWith('Bearer ') || !safeEqual(h.slice(7), account.credentials.apiKey!)) {
      return reply.code(401).send({ error: 'unauthorized', message: 'Send Authorization: Bearer <api key>' });
    }
    const code = (req.body as { clientCode?: string } | undefined)?.clientCode;
    if (code !== undefined && !tenantForClientCode(code)) {
      return reply.code(400).send({ error: 'unknown_client_code', message: `No client ${code}` });
    }
  }

  app.post(
    '/rates',
    { preHandler: auth, schema: { hide: true, body: Type.Object({ clientCode: ClientCode, parcel: Parcel, shipTo: ShipTo }) } },
    async (req) => ({ rates: quote(req.body.parcel, req.body.shipTo.postalCode) }),
  );

  app.post(
    '/shipments',
    {
      preHandler: auth,
      schema: {
        hide: true,
        body: Type.Object({
          clientCode: ClientCode,
          service: Service,
          parcel: Parcel,
          shipTo: ShipTo,
          reference: Type.String({ minLength: 1, maxLength: 100 }),
          codAmountMinor: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000_000 })),
          deliveryNotes: Type.Optional(Type.String({ maxLength: 500 })),
        }),
      },
    },
    async (req, reply) => {
      const { shipment, created } = await createShipment(db, req.body, new Date(), config.speed);
      return reply.code(created ? 201 : 200).send(toShipmentView(shipment, config.publicBaseUrl));
    },
  );

  app.get('/shipments/:tn', { preHandler: auth, schema: { hide: true, params: Tn } }, async (req, reply) => {
    const s = await db.selectFrom('sim.shipments').selectAll().where('tracking_number', '=', req.params.tn).executeTakeFirst();
    if (!s) return reply.code(404).send({ error: 'not_found' });
    return toShipmentView(s, config.publicBaseUrl);
  });

  app.post('/shipments/:tn/void', { preHandler: auth, schema: { hide: true, params: Tn } }, async (req, reply) => {
    const r = await voidShipment(db, req.params.tn, new Date());
    if (r === 'not_found') return reply.code(404).send({ error: 'not_found' });
    if (r === 'already_picked_up') return reply.code(409).send({ error: 'already_picked_up', message: 'The courier already has the parcel' });
    return { trackingNumber: req.params.tn, status: 'voided' };
  });

  // Labels are not secret: anyone with the URL can print one, as with most couriers. So the
  // delivery notes are not on them.
  app.get('/labels/:tn', { schema: { hide: true, params: Tn } }, async (req, reply) => {
    const s = await db.selectFrom('sim.shipments').selectAll().where('tracking_number', '=', req.params.tn).executeTakeFirst();
    if (!s) return reply.code(404).send({ error: 'not_found' });
    return reply
      .type('text/plain; charset=utf-8')
      .send(`BILIS EXPRESS  ${s.service}\n${s.tracking_number}\nREF ${s.reference}\n${s.cod_amount_minor === null ? '' : `COD PHP ${(s.cod_amount_minor / 100).toFixed(2)}\n`}TO ${(s.ship_to as { city?: string }).city ?? ''} ${(s.ship_to as { postalCode?: string }).postalCode ?? ''}\n(simulated label)\n`);
  });
};
