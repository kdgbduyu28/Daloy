import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { seedSimulators } from '../../src/sim/seed.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';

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

test('seeding twice leaves 11 accounts, 12 products and 12 stock rows, and keeps credentials', async () => {
  const before = await db.selectFrom('sim.accounts').select(['id', 'credentials']).orderBy('id').execute();
  await seedSimulators(db, 'https://daloy.example');
  const accounts = await db.selectFrom('sim.accounts').selectAll().orderBy('id').execute();
  expect(accounts).toHaveLength(11);
  expect(accounts.map((a) => a.credentials)).toEqual(before.map((a) => a.credentials));
  expect(accounts.every((a) => a.webhook_url === `https://daloy.example/hooks/${a.system}/${a.id}`)).toBe(true);
  expect(await db.selectFrom('sim.products').select('id').execute()).toHaveLength(12);
  expect(await db.selectFrom('sim.inventory').select('warehouse_sku').execute()).toHaveLength(12);
});

test('channel SKUs differ from warehouse SKUs for every product', async () => {
  const products = await db.selectFrom('sim.products').selectAll().execute();
  expect(products.every((p) => p.channel_sku !== p.warehouse_sku)).toBe(true);
});

test('wms and carrier accounts have no tenant', async () => {
  const shared = await db.selectFrom('sim.accounts').select(['system', 'tenant_slug']).where('system', 'in', ['wms', 'carrier']).execute();
  expect(shared).toHaveLength(2);
  expect(shared.every((a) => a.tenant_slug === null)).toBe(true);
});
