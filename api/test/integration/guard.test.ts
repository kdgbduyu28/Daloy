import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { buildApp } from '../../src/app.js';
import { requireRole } from '../../src/auth/guard.js';
import type { DB } from '../../src/db/schema.js';
import { sessionCookie } from '../helpers/app.js';
import { testConfig } from '../helpers/config.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let app: FastifyInstance;
let ids: SeedIds;

beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  ids = await resetAndSeed(owner, db);
  app = await buildApp({ config: testConfig(), db });
  app.get('/t/staff', { preHandler: requireRole('admin', 'engineer', 'support') }, async (req) => req.scope);
  app.get('/t/any', { preHandler: requireRole('admin', 'engineer', 'support', 'client') }, async (req) => req.scope);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

test('no session → 401', async () => {
  expect((await app.inject({ url: '/t/staff' })).statusCode).toBe(401);
});

test('wrong role → 403', async () => {
  const cookies = await sessionCookie(app, 'client@kapetayo.test');
  expect((await app.inject({ url: '/t/staff', cookies })).statusCode).toBe(403);
});

test('staff get a staff scope; clients get a client scope with their tenant', async () => {
  const staff = await app.inject({ url: '/t/any', cookies: await sessionCookie(app, 'support@pantalan.test') });
  expect(staff.json()).toEqual({ kind: 'staff', userId: ids.users.support });
  const client = await app.inject({ url: '/t/any', cookies: await sessionCookie(app, 'client@kapetayo.test') });
  expect(client.json()).toEqual({ kind: 'client', userId: ids.users.kape, tenantId: ids.tenants['kape-tayo'] });
});
