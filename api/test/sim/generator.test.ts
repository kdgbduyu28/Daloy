import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { generateOrder, generatorTick, heartbeat } from '../../src/sim/generator.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';
import { webhooksFor } from '../helpers/sim.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
beforeEach(() => resetAndSeed(owner, db));
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

const on = { generator: 'on' as const, speed: 1 };
const at = (t0: number, s: number) => new Date(t0 + s * 1000);
const orders = () => db.selectFrom('sim.orders').select('id').execute();

test('nothing is placed without a heartbeat in the last 15 minutes', async () => {
  const t0 = Date.now();
  expect(await generatorTick(db, at(t0, 0), on)).toBeNull();
  await heartbeat(db, at(t0, 0));
  expect(await generatorTick(db, at(t0, 15 * 60 + 1), on)).toBeNull();
  expect(await orders()).toHaveLength(0);
});

test('with a heartbeat: one order per 20 s', async () => {
  const t0 = Date.now();
  await heartbeat(db, at(t0, 0));
  expect(await generatorTick(db, at(t0, 0), on)).not.toBeNull();
  expect(await generatorTick(db, at(t0, 10), on)).toBeNull();
  expect(await generatorTick(db, at(t0, 20), on)).not.toBeNull();
  expect(await orders()).toHaveLength(2);
});

test('SIM_SPEED 4 → every 5 s', async () => {
  const t0 = Date.now();
  await heartbeat(db, at(t0, 0));
  await generatorTick(db, at(t0, 0), { ...on, speed: 4 });
  expect(await generatorTick(db, at(t0, 5), { ...on, speed: 4 })).not.toBeNull();
});

test('SIM_GENERATOR=off → none', async () => {
  await heartbeat(db);
  expect(await generatorTick(db, new Date(), { ...on, generator: 'off' })).toBeNull();
});

test('two ticks for the same slot place one order', async () => {
  const now = new Date();
  await heartbeat(db, now);
  const r = await Promise.all([generatorTick(db, now, on), generatorTick(db, now, on)]);
  expect(r.filter(Boolean)).toHaveLength(1);
});

test('a generated Shopify order enqueues orders/create', async () => {
  const ref = await generateOrder(db, new Date(), Math.random, { tenant: 'lakad', system: 'shopify' });
  expect(ref.system).toBe('shopify');
  const hooks = await webhooksFor(db, 'orders/create');
  expect(hooks).toHaveLength(1);
  expect(JSON.parse(hooks[0]!.body).line_items[0].sku).toMatch(/^LK-/);
});

test('a forced SKU is in the next order and the forced order is used once', async () => {
  const now = new Date();
  await heartbeat(db, now);
  await db.updateTable('sim.generator_state').set({ next_order: JSON.stringify({ tenant: 'kape-tayo', system: 'shopify', warehouseSku: 'KAPE-0003' }) }).execute();
  await generatorTick(db, now, on);
  const [hook] = await webhooksFor(db, 'orders/create');
  expect(JSON.parse(hook!.body).line_items.map((l: { sku: string }) => l.sku)).toContain('KT-DRIP-BAG-10');
  expect((await db.selectFrom('sim.generator_state').select('next_order').executeTakeFirstOrThrow()).next_order).toBeNull();
});

test('every channel can be generated: palengke and Sari Retail too', async () => {
  const p = await generateOrder(db, new Date(), Math.random, { tenant: 'banig-home', system: 'palengke' });
  const r = await generateOrder(db, new Date(), Math.random, { tenant: 'banig-home', system: 'retailer' });
  expect(p.system).toBe('palengke');
  expect(r.externalId).toMatch(/^SRG-PO-\d{6}$/);
  expect(await webhooksFor(db, 'PurchaseOrder')).toHaveLength(1);
});
