import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { appWithDb, sessionCookie } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let ids: SeedIds;
let app: FastifyInstance;
const sys = { kind: 'system' } as const;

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

test('only admins create keys; the key is shown once and then works until revoked', async () => {
  const support = await sessionCookie(app, 'support@pantalan.test');
  const denied = await app.inject({ method: 'POST', url: '/api/api-keys', cookies: support, payload: { tenantId: ids.tenants.lakad, name: 'ERP' } });
  expect(denied.statusCode).toBe(403);

  const admin = await sessionCookie(app, 'admin@pantalan.test');
  const created = await app.inject({ method: 'POST', url: '/api/api-keys', cookies: admin, payload: { tenantId: ids.tenants.lakad, name: 'ERP' } });
  expect(created.statusCode).toBe(201);
  const { id, key } = created.json();
  expect(key).toMatch(/^dly_/);

  const list = await app.inject({ method: 'GET', url: '/api/api-keys', cookies: admin });
  expect(list.body).not.toContain(key);
  expect(list.body).not.toContain('key_hash');
  expect(list.json().items.find((k: { id: string }) => k.id === id)).toMatchObject({ name: 'ERP', tenantName: 'Lakad', revokedAt: null });

  expect((await app.inject({ method: 'GET', url: '/v1/stock', headers: { authorization: `Bearer ${key}` } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'DELETE', url: `/api/api-keys/${id}`, cookies: admin })).statusCode).toBe(204);
  expect((await app.inject({ method: 'GET', url: '/v1/stock', headers: { authorization: `Bearer ${key}` } })).statusCode).toBe(401);
});

test('a client sees only its own subscriptions and resends only its own deliveries', async () => {
  const make = (slug: 'kape-tayo' | 'banig-home') =>
    withScope(db, sys, async (tx) => {
      const tenantId = ids.tenants[slug];
      const s = await tx
        .insertInto('webhook_subscriptions')
        .values({ tenant_id: tenantId, url: `https://${slug}.example.com/h`, events: ['*'], secret_sealed: 'x', updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow();
      const e = await tx.insertInto('api_events').values({ id: crypto.randomUUID(), tenant_id: tenantId, type: 'order.received', data: '{}' }).returning('id').executeTakeFirstOrThrow();
      const d = await tx
        .insertInto('webhook_deliveries')
        .values({ tenant_id: tenantId, subscription_id: s.id, event_id: e.id, status: 'failed', next_attempt_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { subId: s.id, deliveryId: d.id };
    });
  const kape = await make('kape-tayo');
  const banig = await make('banig-home');
  const client = await sessionCookie(app, 'client@kapetayo.test');

  const list = await app.inject({ method: 'GET', url: '/api/webhooks', cookies: client });
  expect(list.json().items.map((s: { id: string }) => s.id)).toEqual([kape.subId]);
  expect(list.json().items[0].last24h).toEqual({ delivered: 0, pending: 0, failed: 1 });

  expect((await app.inject({ method: 'POST', url: `/api/webhook-deliveries/${kape.deliveryId}/resend`, cookies: client })).statusCode).toBe(202);
  expect((await app.inject({ method: 'POST', url: `/api/webhook-deliveries/${banig.deliveryId}/resend`, cookies: client })).statusCode).toBe(404);
  expect((await app.inject({ method: 'GET', url: `/api/webhooks/${banig.subId}/deliveries`, cookies: client })).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: `/api/webhooks/${kape.subId}/enable`, cookies: client })).statusCode).toBe(403);
});
