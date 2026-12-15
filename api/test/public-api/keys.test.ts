import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { generateApiKey, resolveApiKey } from '../../src/public-api/keys.js';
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

const sys = { kind: 'system' } as const;

async function insertKey(revoked = false) {
  const k = generateApiKey();
  await withScope(db, sys, (tx) =>
    tx
      .insertInto('api_keys')
      .values({ tenant_id: ids.tenants['kape-tayo'], name: 't', prefix: k.prefix, key_hash: k.hash, revoked_at: revoked ? new Date() : null })
      .execute(),
  );
  return k;
}

test('a fresh key resolves to its id and tenant', async () => {
  const k = await insertKey();
  const r = await resolveApiKey(db, k.key);
  expect(r).toMatchObject({ tenantId: ids.tenants['kape-tayo'] });
  expect(r!.id).toMatch(/^[0-9a-f-]{36}$/);
});

test('revoked, unknown and near-miss keys do not resolve', async () => {
  const revoked = await insertKey(true);
  const good = await insertKey();
  expect(await resolveApiKey(db, revoked.key)).toBeNull();
  expect(await resolveApiKey(db, generateApiKey().key)).toBeNull();
  const last = good.key.at(-1) === 'A' ? 'B' : 'A';
  expect(await resolveApiKey(db, good.key.slice(0, -1) + last)).toBeNull();
  expect(await resolveApiKey(db, 'not-a-key')).toBeNull();
});

test('the stored row never holds the plaintext key', async () => {
  const k = await insertKey();
  const rows = await withScope(db, sys, (tx) => tx.selectFrom('api_keys').selectAll().execute());
  expect(JSON.stringify(rows)).not.toContain(k.key);
  expect(JSON.stringify(rows)).not.toContain(ids.apiKeys['kape-tayo']);
});

test('the seeded demo keys resolve to their brands', async () => {
  expect((await resolveApiKey(db, ids.apiKeys['banig-home']))?.tenantId).toBe(ids.tenants['banig-home']);
});
