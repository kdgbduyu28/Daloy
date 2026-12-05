import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { openSecrets, sealSecrets } from '../../src/connections/crypto.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { appWithDb, sessionCookie } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';

test('sealed secrets open with the same key only, and tampering is detected', () => {
  const sealed = sealSecrets('k'.repeat(32), { apiKey: 'abc' });
  expect(sealed).not.toContain('abc');
  expect(openSecrets('k'.repeat(32), sealed)).toEqual({ apiKey: 'abc' });
  expect(() => openSecrets('x'.repeat(32), sealed)).toThrow();
  const bytes = Buffer.from(sealed, 'base64url');
  bytes[bytes.length - 1]! ^= 1;
  expect(() => openSecrets('k'.repeat(32), bytes.toString('base64url'))).toThrow();
});

describe('with a database', () => {
  let db: Kysely<DB>;
  let owner: Kysely<DB>;
  let app: FastifyInstance;
  let ids: SeedIds;
  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    app = await appWithDb(db);
  });
  beforeEach(async () => {
    ids = await resetAndSeed(owner, db);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await owner.destroy();
  });

  test('the seed gives Daloy one connection per partner account, with the same ids as the webhook paths', async () => {
    const rows = await withScope(db, { kind: 'system' }, (tx) => tx.selectFrom('connections').select(['id', 'system', 'tenant_id']).execute());
    expect(rows).toHaveLength(11);
    const accounts = await db.selectFrom('sim.accounts').select('id').execute();
    expect(new Set(rows.map((r) => r.id))).toEqual(new Set(accounts.map((a) => a.id)));
  });

  test('clients cannot read connections at all', async () => {
    const rows = await withScope(db, { kind: 'client', userId: ids.users.kape, tenantId: ids.tenants['kape-tayo'] }, (tx) => tx.selectFrom('connections').select('id').execute());
    expect(rows).toEqual([]);
  });

  test('GET /api/connections shows health, never credentials; clients get 403', async () => {
    const r = await app.inject({ url: '/api/connections', cookies: await sessionCookie(app, 'support@pantalan.test') });
    expect(r.statusCode).toBe(200);
    // Field names are listed (the UI's write-only form); no stored value ever is.
    const values = (await db.selectFrom('sim.accounts').select('credentials').execute()).flatMap((a) => Object.values(a.credentials as Record<string, string>));
    for (const v of values.filter((v) => v.length > 12)) expect(r.body).not.toContain(v);
    expect(r.body).not.toContain('"secrets"');
    expect(r.json().items[0]).toHaveProperty('last_error');
    expect((await app.inject({ url: '/api/connections', cookies: await sessionCookie(app, 'client@kapetayo.test') })).statusCode).toBe(403);
  });
});
