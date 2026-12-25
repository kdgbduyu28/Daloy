import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { deliverDue } from '../../src/webhooks/deliver.js';
import { verifySignature } from '../../src/webhooks/signing.js';
import { appDb, ownerDb } from '../helpers/db.js';
import { advance, drain, startLive, type Live } from '../helpers/live.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let live: Live;
beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
beforeEach(async () => {
  live = await startLive(db, owner);
});
afterEach(async () => {
  await live.close();
});
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

test('a brand subscribes, posts an order through /v1 and receives signed order.received then order.shipped', async () => {
  const headers = (idem?: string) => ({ authorization: `Bearer ${live.ids.apiKeys['kape-tayo']}`, ...(idem ? { 'idempotency-key': idem } : {}) });
  const subscribed = await live.app.inject({
    method: 'POST',
    url: '/v1/webhooks',
    headers: headers('sub-1'),
    payload: { url: `${live.base}/sim/brand-hooks/kape-tayo`, events: ['order.received', 'order.shipped'] },
  });
  expect(subscribed.statusCode).toBe(201);
  const { secret } = subscribed.json();

  const created = await live.app.inject({
    method: 'POST',
    url: '/v1/orders',
    headers: headers('order-1'),
    payload: {
      reference: 'B2B-2001',
      customer: { name: 'Cafe Uno' },
      shipTo: { name: 'Cafe Uno', line1: '5 Katipunan Ave.', city: 'Quezon City', province: 'Metro Manila', postalCode: '1108', country: 'PH' },
      lines: [{ sku: 'KAPE-0001', qty: 2, unitPriceMinor: 40000 }],
      currency: 'PHP',
      shippingFeeMinor: 15000,
      paymentMethod: 'cod',
      codAmountMinor: 95000,
      deliveryNotes: 'Blue gate, ring twice',
    },
  });
  expect(created.statusCode).toBe(201);
  const orderId = created.json().id;

  await drain(live);
  await advance(live, 20);
  for (let i = 0; i < 5; i++) await deliverDue({ db, secretsKey: live.deps.secretsKey, allowPrivate: true });
  expect(live.failures).toEqual([]);

  const inbox = await db.selectFrom('sim.brand_inbox').selectAll().where('tenant_slug', '=', 'kape-tayo').orderBy('id').execute();
  const bodies = inbox.map((m) => JSON.parse(m.body) as { type: string; data: { orderId: string } });
  expect(bodies.filter((b) => b.data.orderId === orderId).map((b) => b.type)).toEqual(['order.received', 'order.shipped']);
  for (const m of inbox) expect(verifySignature(secret, m.body, m.headers['daloy-signature']!)).toBe(true);

  const order = await live.app.inject({ method: 'GET', url: `/v1/orders/${orderId}`, headers: headers() });
  expect(order.json().status).toBe('shipped');
  expect(order.json().shipments[0]).toMatchObject({ carrier: 'bilis', trackingNumber: expect.any(String) });

  // The courier was told what to collect, and reads the note.
  const parcel = await db.selectFrom('sim.shipments').selectAll().executeTakeFirstOrThrow();
  expect(parcel).toMatchObject({ cod_amount_minor: 95000, delivery_notes: 'Blue gate, ring twice' });
});

test('a brand cancels an order at the warehouse through /v1: it is stopped there and order.cancelled comes once', async () => {
  const auth = { authorization: `Bearer ${live.ids.apiKeys['kape-tayo']}` };
  const created = await live.app.inject({
    method: 'POST',
    url: '/v1/orders',
    headers: { ...auth, 'idempotency-key': 'order-1' },
    payload: {
      reference: 'B2B-2002',
      customer: { name: 'Cafe Uno' },
      shipTo: { name: 'Cafe Uno', line1: '5 Katipunan Ave.', city: 'Quezon City', province: 'Metro Manila', postalCode: '1108', country: 'PH' },
      lines: [{ sku: 'KAPE-0001', qty: 2, unitPriceMinor: 40000 }],
      currency: 'PHP',
    },
  });
  const orderId = created.json().id;
  await drain(live);
  const r = await live.app.inject({ method: 'POST', url: `/v1/orders/${orderId}/cancel`, headers: { ...auth, 'idempotency-key': 'cancel-1' } });
  expect(r.statusCode).toBe(202);
  await drain(live);
  expect(live.failures).toEqual([]);

  const order = await live.app.inject({ method: 'GET', url: `/v1/orders/${orderId}`, headers: auth });
  expect(order.json().status).toBe('cancelled');
  expect(await db.selectFrom('sim.wms_orders').select('status').execute()).toEqual([{ status: 'cancelled' }]);
  const events = await live.app.inject({ method: 'GET', url: '/v1/events?type=order.cancelled', headers: auth });
  expect(events.json().data).toHaveLength(1);
});
