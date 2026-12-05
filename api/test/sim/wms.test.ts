import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { setChaos } from '../../src/sim/chaos.js';
import { createChannelOrder } from '../../src/sim/channels.js';
import { wmsTick } from '../../src/sim/wms/store.js';
import { appWithDb } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';
import { customer, minutes, simAccount, webhooksFor } from '../helpers/sim.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let app: FastifyInstance;
let key: string;
beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  app = await appWithDb(db);
});
beforeEach(async () => {
  await resetAndSeed(owner, db);
  key = (await simAccount(db, 'wms')).credentials.apiKey!;
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

const h = () => ({ 'x-api-key': key });
const shipTo = { name: 'Andrea Santos', city: 'Quezon City', postalCode: '1100' };
const create = (lines = [{ sku: 'KAPE-0001', qty: 2 }], externalRef = 'ord-1', extra: object = {}) =>
  app.inject({ method: 'POST', url: '/sim/wms/v1/orders', headers: h(), payload: { clientCode: 'KAPE', externalRef, lines, shipTo, ...extra } });
const get = async (id: string) => (await app.inject({ url: `/sim/wms/v1/orders/${id}`, headers: h() })).json();
const cancel = (id: string) => app.inject({ method: 'POST', url: `/sim/wms/v1/orders/${id}/cancel`, headers: h() });
const label = (id: string) =>
  app.inject({ method: 'POST', url: `/sim/wms/v1/orders/${id}/label`, headers: h(), payload: { trackingNumber: 'BX0000000001', labelUrl: 'http://x/label' } });
const stock = async (sku: string) =>
  (await app.inject({ url: '/sim/wms/v1/inventory?clientCode=KAPE', headers: h() })).json().items.find((i: { sku: string }) => i.sku === sku);

/** Accepted → picking → packed. */
async function toPacked(id: string) {
  await wmsTick(db, minutes(2));
  await wmsTick(db, minutes(5));
  expect((await get(id)).status).toBe('packed');
}

test('an unknown SKU → 422 with the SKU list; rejectSkus chaos makes a known SKU unknown', async () => {
  const r = await create([{ sku: 'KAPE-9999', qty: 1 }]);
  expect(r.statusCode).toBe(422);
  expect(r.json()).toEqual({ error: 'unknown_sku', skus: ['KAPE-9999'] });
  await setChaos(db, 'wms', null, { rejectSkus: ['KAPE-0003'] }, 3600);
  const c = await create([{ sku: 'KAPE-0003', qty: 1 }]);
  expect(c.json()).toEqual({ error: 'unknown_sku', skus: ['KAPE-0003'] });
});

test('not enough stock → 422 insufficient_stock, and nothing stays reserved', async () => {
  const r = await create([{ sku: 'KAPE-0001', qty: 1 }, { sku: 'KAPE-0004', qty: 999 }]);
  expect(r.json()).toEqual({ error: 'insufficient_stock', skus: ['KAPE-0004'] });
  expect((await stock('KAPE-0001')).reserved).toBe(0);
});

test('the same externalRef twice → one order, one reservation', async () => {
  const [a, b] = await Promise.all([create(), create()]);
  expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
  expect(a.json().id).toBe(b.json().id);
  expect((await stock('KAPE-0001')).reserved).toBe(2);
});

test('the tick takes an order to packed (webhook), then label → shipped (webhook) and stock leaves', async () => {
  const id = (await create()).json().id;
  await wmsTick(db, minutes(2));
  expect((await get(id)).status).toBe('picking');
  await wmsTick(db, minutes(5));
  const packed = await get(id);
  expect(packed.status).toBe('packed');
  expect(packed.packed.weightGrams).toBe(150 + 2 * 260);
  expect(await webhooksFor(db, 'order.packed')).toHaveLength(1);
  expect((await label(id)).statusCode).toBe(200);
  await wmsTick(db, minutes(10));
  expect((await get(id)).status).toBe('shipped');
  const [shipped] = await webhooksFor(db, 'order.shipped');
  expect(JSON.parse(shipped!.body)).toMatchObject({ event: 'order.shipped', externalRef: 'ord-1', data: { trackingNumber: 'BX0000000001' } });
  expect(await stock('KAPE-0001')).toEqual({ sku: 'KAPE-0001', onHand: 118, reserved: 0, available: 118 });
});

test('label before packing → 409 invalid_state', async () => {
  const id = (await create()).json().id;
  const r = await label(id);
  expect(r.statusCode).toBe(409);
  expect(r.json()).toEqual({ error: 'invalid_state', status: 'accepted' });
});

test('cancel while picking releases stock; cancel after shipping → 409', async () => {
  const a = (await create()).json().id;
  await wmsTick(db, minutes(2));
  expect((await cancel(a)).json().status).toBe('cancelled');
  expect((await cancel(a)).statusCode).toBe(200);
  expect((await stock('KAPE-0001')).reserved).toBe(0);

  const b = (await create(undefined, 'ord-2')).json().id;
  await toPacked(b);
  await label(b);
  await wmsTick(db, minutes(10));
  const r = await cancel(b);
  expect(r.statusCode).toBe(409);
  expect(r.json().error).toBe('already_shipped');
});

test('a cancel racing the tick that ships: exactly one wins', async () => {
  const id = (await create()).json().id;
  await toPacked(id);
  await label(id);
  const [, c] = await Promise.all([wmsTick(db, minutes(10)), cancel(id)]);
  const final = (await get(id)).status;
  const shippedHooks = await webhooksFor(db, 'order.shipped');
  if (final === 'shipped') {
    expect(c.statusCode).toBe(409);
    expect(shippedHooks).toHaveLength(1);
  } else {
    expect(final).toBe('cancelled');
    expect(c.statusCode).toBe(200);
    expect(shippedHooks).toHaveLength(0);
  }
  const s = await stock('KAPE-0001');
  expect(s.reserved).toBe(0);
  expect(s.onHand).toBe(final === 'shipped' ? 118 : 120);
});

test('partialShipmentRate 1 → fewer units packed than ordered, the rest backordered', async () => {
  await setChaos(db, 'wms', null, { partialShipmentRate: 1 }, 3600);
  const id = (await create([{ sku: 'KAPE-0001', qty: 2 }, { sku: 'KAPE-0002', qty: 1 }])).json().id;
  await wmsTick(db, minutes(2), { random: () => 0 });
  await wmsTick(db, minutes(5), { random: () => 0 });
  const o = await get(id);
  expect(o.packed.lines).toEqual([{ sku: 'KAPE-0001', qty: 1 }, { sku: 'KAPE-0002', qty: 1 }]);
  expect(o.packed.backordered).toEqual([{ sku: 'KAPE-0001', qty: 1 }]);
});

test('cancelAfterPacking: packing cancels the Shopify order it came from, once', async () => {
  const shop = await simAccount(db, 'shopify', 'kape-tayo');
  await setChaos(db, 'shopify', shop.id, { cancelAfterPacking: true }, 3600);
  const ch = await createChannelOrder(db, shop.id, { lines: [{ channelSku: 'KT-ARABICA-250', qty: 1 }], customer });
  const id = (await create([{ sku: 'KAPE-0001', qty: 1 }], 'ord-c', { channelOrderNumber: ch.number })).json().id;
  await toPacked(id);
  expect(await webhooksFor(db, 'orders/cancelled')).toHaveLength(1);
  const row = await db.selectFrom('sim.orders').select('status').where('number', '=', ch.number).executeTakeFirstOrThrow();
  expect(row.status).toBe('cancelled');
  expect(await db.selectFrom('sim.chaos').select('id').execute()).toHaveLength(0);
});

test('a bad X-Api-Key → 401; a body that is not JSON → 400', async () => {
  expect((await app.inject({ url: '/sim/wms/v1/inventory?clientCode=KAPE', headers: { 'x-api-key': 'nope' } })).statusCode).toBe(401);
  const r = await app.inject({ method: 'POST', url: '/sim/wms/v1/orders', headers: { ...h(), 'content-type': 'application/json' }, payload: '{oops' });
  expect(r.statusCode).toBe(400);
});
