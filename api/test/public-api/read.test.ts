import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { CLIENT_TIMELINE } from '../../src/orders/client-view.js';
import { appWithDb } from '../helpers/app.js';
import { testConfig } from '../helpers/config.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { canonical, intake } from '../helpers/flow.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let ids: SeedIds;
let app: FastifyInstance;
const sys = { kind: 'system' } as const;

beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  ids = await resetAndSeed(owner, db);
  app = await appWithDb(db);
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

const auth = (slug: keyof SeedIds['apiKeys']) => ({ authorization: `Bearer ${ids.apiKeys[slug]}` });
const get = (url: string, slug: keyof SeedIds['apiKeys'] = 'kape-tayo') => app.inject({ method: 'GET', url, headers: auth(slug) });

test('no key or a revoked key → 401 unauthorized', async () => {
  const none = await app.inject({ method: 'GET', url: '/v1/orders' });
  expect(none.statusCode).toBe(401);
  expect(none.json()).toMatchObject({ error: 'unauthorized' });

  await withScope(db, sys, (tx) => tx.updateTable('api_keys').set({ revoked_at: new Date() }).where('tenant_id', '=', ids.tenants.lakad).execute());
  const revoked = await get('/v1/orders', 'lakad');
  expect(revoked.statusCode).toBe(401);
});

test('a brand lists only its own orders and cannot open another brand’s', async () => {
  const kape = await intake(db, ids.tenants['kape-tayo'], canonical());
  const banig = await intake(db, ids.tenants['banig-home'], canonical({ lines: [{ channelSku: 'BH-BANIG-QUEEN', qty: 1, unitPriceMinor: 1000 }] }));
  const r = await get('/v1/orders');
  expect(r.statusCode).toBe(200);
  const listed = r.json().data.map((o: { id: string }) => o.id);
  expect(listed).toContain(kape.orderId);
  expect(listed).not.toContain(banig.orderId);

  const cross = await get(`/v1/orders/${banig.orderId}`);
  expect(cross.statusCode).toBe(404);
  expect(cross.json()).toMatchObject({ error: 'not_found' });
});

test('an order shows no internal detail', async () => {
  const { orderId } = await intake(db, ids.tenants['kape-tayo'], canonical());
  await withScope(db, sys, (tx) =>
    tx.insertInto('order_timeline').values({ tenant_id: ids.tenants['kape-tayo'], order_id: orderId, kind: 'retry', message: 'internal', detail: '{}' }).execute(),
  );
  const r = await get(`/v1/orders/${orderId}`);
  expect(r.statusCode).toBe(200);
  const body = r.json();
  expect(body).not.toHaveProperty('steps');
  expect(body).not.toHaveProperty('messages');
  expect(body).not.toHaveProperty('run');
  expect(body).not.toHaveProperty('customer');
  expect(body.timeline.length).toBeGreaterThan(0);
  expect(body.timeline.every((t: { kind: string }) => CLIENT_TIMELINE.has(t.kind))).toBe(true);
});

test('paging with a cursor, and a garbage cursor is refused', async () => {
  // orders has FORCE ROW LEVEL SECURITY, so even the owner role cannot clear earlier tests' rows;
  // page over a reference only this test uses instead.
  const ref = '#PAGE-' + Math.floor(Math.random() * 1e9);
  for (let i = 0; i < 3; i++) {
    await intake(db, ids.tenants['banig-home'], canonical({ channelOrderNumber: ref, lines: [{ channelSku: 'BH-BANIG-QUEEN', qty: 1, unitPriceMinor: 1000 }] }));
  }
  const q = `reference=${encodeURIComponent(ref)}`;
  const first = await get(`/v1/orders?limit=2&${q}`, 'banig-home');
  expect(first.json().data).toHaveLength(2);
  expect(first.json().nextCursor).toEqual(expect.any(String));
  const second = await get(`/v1/orders?limit=2&${q}&cursor=${first.json().nextCursor}`, 'banig-home');
  expect(second.json().data).toHaveLength(1);
  expect(second.json().nextCursor).toBeNull();
  const seen = [...first.json().data, ...second.json().data].map((o: { id: string }) => o.id);
  expect(new Set(seen).size).toBe(3);

  const bad = await get('/v1/orders?cursor=bm90LWEtY3Vyc29y', 'banig-home');
  expect(bad.statusCode).toBe(400);
  expect(bad.json()).toMatchObject({ error: 'invalid_cursor' });
});

test('stock shows available = on hand − reserved − safety buffer', async () => {
  await withScope(db, sys, (tx) =>
    tx
      .updateTable('inventory_levels')
      .set({ on_hand: 10, reserved: 3, safety_buffer: 2 })
      .where('tenant_id', '=', ids.tenants['kape-tayo'])
      .where('warehouse_sku', '=', 'KAPE-0001')
      .execute(),
  );
  const r = await get('/v1/stock?sku=KAPE-0001');
  expect(r.json().data).toEqual([{ sku: 'KAPE-0001', onHand: 10, reserved: 3, available: 5 }]);
});

test('an out-of-range limit is a 400 invalid_request', async () => {
  const r = await get('/v1/orders?limit=500');
  expect(r.statusCode).toBe(400);
  expect(r.json()).toMatchObject({ error: 'invalid_request' });
});

test('rate limit per key answers 429 rate_limited with retry-after', async () => {
  const c = testConfig();
  const limited = await appWithDb(db, { config: { ...c, publicApi: { ...c.publicApi, rateLimitPerMinute: 3 } } });
  try {
    for (let i = 0; i < 3; i++) {
      expect((await limited.inject({ method: 'GET', url: '/v1/stock', headers: auth('kape-tayo') })).statusCode).toBe(200);
    }
    const r = await limited.inject({ method: 'GET', url: '/v1/stock', headers: auth('kape-tayo') });
    expect(r.statusCode).toBe(429);
    expect(r.json()).toMatchObject({ error: 'rate_limited' });
    expect(r.headers['retry-after']).toBeDefined();
    // Another brand's key has its own quota.
    expect((await limited.inject({ method: 'GET', url: '/v1/stock', headers: auth('banig-home') })).statusCode).toBe(200);
  } finally {
    await limited.close();
  }
});

test('the OpenAPI document lists only /v1 paths', async () => {
  const r = await app.inject({ method: 'GET', url: '/docs/json' });
  expect(r.statusCode).toBe(200);
  const paths = Object.keys(r.json().paths);
  expect(paths.length).toBeGreaterThan(0);
  expect(paths.every((p) => p.startsWith('/v1'))).toBe(true);
  expect(paths).not.toContain('/api/auth/login');
});

test('GET /v1/me names the brand and key, and never shows the key', async () => {
  const r = await get('/v1/me', 'banig-home');
  expect(r.statusCode).toBe(200);
  expect(r.json()).toEqual({
    brand: { id: ids.tenants['banig-home'], slug: 'banig-home', name: expect.any(String) },
    apiKey: { id: expect.any(String), name: expect.any(String) },
  });
  expect(r.body).not.toContain(ids.apiKeys['banig-home']);
  expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: 'Bearer dly_wrong' } })).statusCode).toBe(401);
});
