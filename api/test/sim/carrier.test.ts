import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { carrierTick } from '../../src/sim/carrier/store.js';
import { appWithDb } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';
import { minutes, simAccount, webhooksFor } from '../helpers/sim.js';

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
  key = (await simAccount(db, 'carrier')).credentials.apiKey!;
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

const parcel = { weightGrams: 1200, lengthCm: 30, widthCm: 20, heightCm: 10 };
const shipTo = (postalCode: string) => ({ name: 'Andrea Santos', city: 'X', postalCode });
const post = (url: string, payload: object, auth = key) =>
  app.inject({ method: 'POST', url: `/sim/bilis/v1${url}`, headers: { authorization: `Bearer ${auth}` }, payload });
const buy = (reference = 'ref-1') => post('/shipments', { clientCode: 'KAPE', service: 'STANDARD', parcel, shipTo: shipTo('1100'), reference });

test('rates: EXPRESS costs more than STANDARD; Metro Manila is cheaper than Cebu', async () => {
  const metro = (await post('/rates', { clientCode: 'KAPE', parcel, shipTo: shipTo('1100') })).json().rates;
  const cebu = (await post('/rates', { clientCode: 'KAPE', parcel, shipTo: shipTo('6000') })).json().rates;
  expect(metro[1].amountMinor).toBeGreaterThan(metro[0].amountMinor);
  expect(metro[0].amountMinor).toBeLessThan(cebu[0].amountMinor);
});

test('a wrong API key → 401; an unknown client code → 400', async () => {
  expect((await post('/rates', { clientCode: 'KAPE', parcel, shipTo: shipTo('1100') }, 'nope')).statusCode).toBe(401);
  expect((await post('/rates', { clientCode: 'ACME', parcel, shipTo: shipTo('1100') })).statusCode).toBe(400);
});

test('buying twice with one reference returns one tracking number', async () => {
  const a = await buy();
  const b = await buy();
  expect(a.statusCode).toBe(201);
  expect(b.statusCode).toBe(200);
  expect(a.json().trackingNumber).toMatch(/^BX\d{10}$/);
  expect(b.json().trackingNumber).toBe(a.json().trackingNumber);
});

test('void before pickup works; after pickup → 409', async () => {
  const a = (await buy('ref-a')).json().trackingNumber;
  expect((await post(`/shipments/${a}/void`, {})).statusCode).toBe(200);
  const b = (await buy('ref-b')).json().trackingNumber;
  await carrierTick(db, minutes(3));
  const r = await post(`/shipments/${b}/void`, {});
  expect(r.statusCode).toBe(409);
  expect(r.json().error).toBe('already_picked_up');
});

test('the tick moves a shipment through every status, one webhook per step', async () => {
  const tn = (await buy()).json().trackingNumber;
  for (const m of [3, 9, 20, 26]) await carrierTick(db, minutes(m));
  const s = (await app.inject({ url: `/sim/bilis/v1/shipments/${tn}`, headers: { authorization: `Bearer ${key}` } })).json();
  expect(s.status).toBe('delivered');
  expect(s.events.map((e: { status: string }) => e.status)).toEqual(['label_created', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered']);
  const hooks = await webhooksFor(db, 'tracking.updated');
  expect(hooks.map((h) => JSON.parse(h.body).status)).toEqual(['picked_up', 'in_transit', 'out_for_delivery', 'delivered']);
});

test('a label is not picked up while its warehouse order has not shipped', async () => {
  const tn = (await buy()).json().trackingNumber;
  await db
    .insertInto('sim.wms_orders')
    .values({ client_code: 'KAPE', external_ref: 'x', lines: '[]', ship_to: '{}', status: 'labelled', label: JSON.stringify({ trackingNumber: tn, labelUrl: 'u' }) })
    .execute();
  await carrierTick(db, minutes(3));
  const s = await db.selectFrom('sim.shipments').select('status').where('tracking_number', '=', tn).executeTakeFirstOrThrow();
  expect(s.status).toBe('label_created');
});

test('a label waiting for its warehouse order is checked again a minute later, not every tick', async () => {
  const tn = (await buy()).json().trackingNumber;
  await db
    .insertInto('sim.wms_orders')
    .values({ client_code: 'KAPE', external_ref: 'y', lines: '[]', ship_to: '{}', status: 'labelled', label: JSON.stringify({ trackingNumber: tn, labelUrl: 'u' }) })
    .execute();
  const now = minutes(3);
  await carrierTick(db, now);
  const s = await db.selectFrom('sim.shipments').select('next_step_at').where('tracking_number', '=', tn).executeTakeFirstOrThrow();
  expect(s.next_step_at!.getTime()).toBe(now.getTime() + 60_000);
});

test('cash on delivery is on the shipment and the label; the delivery notes are not on the public label', async () => {
  const s = (await post('/shipments', { clientCode: 'KAPE', service: 'STANDARD', parcel, shipTo: shipTo('1100'), reference: 'cod-1', codAmountMinor: 123450, deliveryNotes: 'Blue gate' })).json();
  expect(s.codAmountMinor).toBe(123450);
  const label = await app.inject({ url: `/sim/bilis/v1/labels/${s.trackingNumber}` });
  expect(label.body).toContain('COD PHP 1234.50');
  expect(label.body).not.toContain('Blue gate');
  expect((await buy()).json().codAmountMinor).toBeNull();
});
