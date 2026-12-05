import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let ids: SeedIds;

beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  ids = await resetAndSeed(owner, db);
});
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

const kapeScope = () =>
  ({ kind: 'client', userId: ids.users.kape, tenantId: ids.tenants['kape-tayo'] }) as const;

test('client sees only its own tenant', async () => {
  const rows = await withScope(db, kapeScope(), (tx) => tx.selectFrom('tenants').select('slug').execute());
  expect(rows.map((r) => r.slug)).toEqual(['kape-tayo']);
});

test('staff sees all tenants', async () => {
  const rows = await withScope(db, { kind: 'staff', userId: ids.users.admin }, (tx) =>
    tx.selectFrom('tenants').select('slug').execute(),
  );
  expect(rows).toHaveLength(3);
});

test('no scope fails closed: reads return nothing, writes are rejected', async () => {
  const rows = await db.selectFrom('tenants').selectAll().execute();
  expect(rows).toEqual([]);
  await expect(db.insertInto('tenants').values({ slug: 'x', name: 'X' }).execute()).rejects.toThrow();
});

test('client cannot read audit_log', async () => {
  await withScope(db, { kind: 'system' }, (tx) =>
    tx.insertInto('audit_log').values({ action: 'test.entry', detail: JSON.stringify({}) }).execute(),
  );
  const rows = await withScope(db, kapeScope(), (tx) => tx.selectFrom('audit_log').selectAll().execute());
  expect(rows).toEqual([]);
});

test('client sees users of its own tenant only, never staff', async () => {
  const rows = await withScope(db, kapeScope(), (tx) => tx.selectFrom('users').select('email').execute());
  expect(rows.map((r) => r.email)).toEqual(['client@kapetayo.test']);
});

test('client cannot change tenants', async () => {
  await expect(
    withScope(db, kapeScope(), (tx) =>
      tx.updateTable('tenants').set({ name: 'Hacked' }).where('slug', '=', 'kape-tayo').execute(),
    ),
  ).resolves.toEqual([expect.objectContaining({ numUpdatedRows: 0n })]);
});

test('scope does not leak to the next transaction on the same pool', async () => {
  await withScope(db, { kind: 'staff', userId: ids.users.admin }, async () => undefined);
  const rows = await db.selectFrom('tenants').selectAll().execute();
  expect(rows).toEqual([]);
});
