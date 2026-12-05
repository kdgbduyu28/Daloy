import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { consume, release, reserve } from '../../src/inventory/ledger.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { canonical, intake, stock } from '../helpers/flow.js';

const sys = { kind: 'system' } as const;
let db: Kysely<DB>;
let owner: Kysely<DB>;
let ids: SeedIds;
let kape: string;
beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
beforeEach(async () => {
  ids = await resetAndSeed(owner, db);
  kape = ids.tenants['kape-tayo'];
});
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

const newOrder = async () => (await intake(db, kape, canonical())).orderId;
const tx = <T>(fn: Parameters<typeof withScope<T>>[2]) => withScope(db, sys, fn);

test('reserve is all or nothing: a short line reserves nothing and is named', async () => {
  const o = await newOrder();
  const r = await tx((t) => reserve(t, kape, o, [{ warehouseSku: 'KAPE-0001', qty: 2 }, { warehouseSku: 'KAPE-0004', qty: 41 }]));
  expect(r).toEqual({ ok: false, short: ['KAPE-0004'] });
  expect((await stock(db, kape, 'KAPE-0001')).reserved).toBe(0);
});

test('reserving twice for one order holds the stock once', async () => {
  const o = await newOrder();
  await tx((t) => reserve(t, kape, o, [{ warehouseSku: 'KAPE-0001', qty: 2 }]));
  await tx((t) => reserve(t, kape, o, [{ warehouseSku: 'KAPE-0001', qty: 2 }]));
  expect(await stock(db, kape, 'KAPE-0001')).toEqual({ on_hand: 120, reserved: 2 });
});

test('the safety buffer is not reservable', async () => {
  await tx((t) => t.updateTable('inventory_levels').set({ safety_buffer: 39 }).where('warehouse_sku', '=', 'KAPE-0004').execute());
  const o = await newOrder();
  expect(await tx((t) => reserve(t, kape, o, [{ warehouseSku: 'KAPE-0004', qty: 2 }]))).toEqual({ ok: false, short: ['KAPE-0004'] });
});

test('consume part, then release returns only the rest', async () => {
  const o = await newOrder();
  await tx((t) => reserve(t, kape, o, [{ warehouseSku: 'KAPE-0001', qty: 3 }]));
  await tx((t) => consume(t, kape, o, [{ warehouseSku: 'KAPE-0001', qty: 1 }]));
  expect(await stock(db, kape, 'KAPE-0001')).toEqual({ on_hand: 119, reserved: 2 });
  expect(await tx((t) => release(t, kape, o))).toBe(2);
  expect(await tx((t) => release(t, kape, o))).toBe(0);
  expect(await stock(db, kape, 'KAPE-0001')).toEqual({ on_hand: 119, reserved: 0 });
});

test('two orders racing for the last units: exactly one gets them', async () => {
  await tx((t) => t.updateTable('inventory_levels').set({ on_hand: 3 }).where('warehouse_sku', '=', 'KAPE-0004').execute());
  const [a, b] = [await newOrder(), await newOrder()];
  const r = await Promise.all([a, b].map((o) => tx((t) => reserve(t, kape, o, [{ warehouseSku: 'KAPE-0004', qty: 2 }]))));
  expect(r.filter((x) => x.ok)).toHaveLength(1);
  expect((await stock(db, kape, 'KAPE-0004')).reserved).toBe(2);
});
