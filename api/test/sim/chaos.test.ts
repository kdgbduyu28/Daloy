import Fastify, { type FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { ChaosSettings } from '../../src/sim/chaos.js';
import { clearChaos, getChaos, registerChaos, setChaos } from '../../src/sim/chaos.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { appWithDb, sessionCookie } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';
import { simAccount } from '../helpers/sim.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let app: FastifyInstance;
beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  app = await appWithDb(db);
});
beforeEach(() => resetAndSeed(owner, db));
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

test('no chaos row → {}', async () => {
  expect(await getChaos(db, 'wms', null)).toEqual({});
});

test('set then get returns the settings; after expiry it is {}', async () => {
  const now = new Date();
  const expiresAt = await setChaos(db, 'wms', null, { errorRate: 0.5 }, 60, now);
  expect(await getChaos(db, 'wms', null, now)).toEqual({ errorRate: 0.5 });
  expect(await getChaos(db, 'wms', null, new Date(expiresAt.getTime() + 1))).toEqual({});
});

test('a newer setting replaces the older one for the same system and account', async () => {
  const shop = await simAccount(db, 'shopify', 'kape-tayo');
  await setChaos(db, 'shopify', shop.id, { errorRate: 1 }, 60);
  await setChaos(db, 'shopify', shop.id, { latencyMs: 10 }, 60);
  expect(await getChaos(db, 'shopify', shop.id)).toEqual({ latencyMs: 10 });
  expect(await getChaos(db, 'shopify', null)).toEqual({});
  expect(await db.selectFrom('sim.chaos').select('id').execute()).toHaveLength(1);
});

test('ttl outside 1–3600 is refused', async () => {
  await expect(setChaos(db, 'wms', null, {}, 0)).rejects.toThrow(RangeError);
  const cookies = await sessionCookie(app, 'engineer@pantalan.test');
  for (const ttlSeconds of [0, 3601]) {
    const r = await app.inject({ method: 'PUT', url: '/api/sim/chaos', cookies, payload: { system: 'wms', settings: { errorRate: 1 }, ttlSeconds } });
    expect(r.statusCode).toBe(400);
  }
});

test('engineers set and clear chaos through the API, audited; support gets 403', async () => {
  const cookies = await sessionCookie(app, 'engineer@pantalan.test');
  const put = await app.inject({ method: 'PUT', url: '/api/sim/chaos', cookies, payload: { system: 'carrier', settings: { rateLimitStorm: true }, ttlSeconds: 30 } });
  expect(put.statusCode).toBe(200);
  expect((await app.inject({ url: '/api/sim/chaos', cookies })).json().items).toHaveLength(1);
  const del = await app.inject({ method: 'DELETE', url: '/api/sim/chaos', cookies });
  expect(del.statusCode).toBe(204);
  expect(await getChaos(db, 'carrier', null)).toEqual({});
  const actions = await withScope(db, { kind: 'system' }, (tx) => tx.selectFrom('audit_log').select('action').where('action', 'like', 'sim.%').execute());
  expect(actions.map((a) => a.action).sort()).toEqual(['sim.chaos_cleared', 'sim.chaos_set']);

  const support = await sessionCookie(app, 'support@pantalan.test');
  const denied = await app.inject({ method: 'PUT', url: '/api/sim/chaos', cookies: support, payload: { system: 'wms', settings: {} } });
  expect(denied.statusCode).toBe(403);
});

test('unknown settings and accounts of another system are rejected', async () => {
  const cookies = await sessionCookie(app, 'engineer@pantalan.test');
  const bad = await app.inject({ method: 'PUT', url: '/api/sim/chaos', cookies, payload: { system: 'wms', settings: { meltdown: true } } });
  expect(bad.statusCode).toBe(400);
  const wms = await simAccount(db, 'wms');
  const wrong = await app.inject({ method: 'PUT', url: '/api/sim/chaos', cookies, payload: { system: 'shopify', accountId: wms.id, settings: {} } });
  expect(wrong.json()).toEqual({ error: 'unknown_account' });
});

describe('request hook', () => {
  let dummy: FastifyInstance;
  beforeEach(async () => {
    dummy = Fastify();
    dummy.decorateRequest('simChaos', null as unknown as ChaosSettings);
    registerChaos(dummy, db, 'wms', () => null, { random: () => 0 });
    dummy.get('/x', async () => ({ hello: 'world', padding: 'x'.repeat(40) }));
    await dummy.ready();
  });
  afterEach(async () => {
    await dummy.close();
    await clearChaos(db);
  });
  const set = (s: ChaosSettings) => setChaos(db, 'wms', null, s, 60);

  test('errorRate 1 → 500', async () => {
    await set({ errorRate: 1 });
    expect((await dummy.inject({ url: '/x' })).statusCode).toBe(500);
  });
  test('rateLimitStorm → 429 with Retry-After 5', async () => {
    await set({ rateLimitStorm: true });
    const r = await dummy.inject({ url: '/x' });
    expect(r.statusCode).toBe(429);
    expect(r.headers['retry-after']).toBe('5');
  });
  test('malformedRate 1 → the body is not valid JSON', async () => {
    await set({ malformedRate: 1 });
    const r = await dummy.inject({ url: '/x' });
    expect(r.statusCode).toBe(200);
    expect(() => JSON.parse(r.body)).toThrow();
  });
  test('latencyMs 200 → the response takes at least 200 ms', async () => {
    await set({ latencyMs: 200 });
    const t = Date.now();
    await dummy.inject({ url: '/x' });
    expect(Date.now() - t).toBeGreaterThanOrEqual(195);
  });
  test('no chaos → normal response', async () => {
    expect((await dummy.inject({ url: '/x' })).json()).toMatchObject({ hello: 'world' });
  });
});

test('channel chaos needs an account; WMS and carrier chaos must not have one', async () => {
  const cookies = await sessionCookie(app, 'engineer@pantalan.test');
  const noAccount = await app.inject({ method: 'PUT', url: '/api/sim/chaos', cookies, payload: { system: 'shopify', settings: { errorRate: 1 } } });
  expect(noAccount.statusCode).toBe(400);
  expect(noAccount.json()).toEqual({ error: 'account_required' });
  const wms = await simAccount(db, 'wms');
  const withAccount = await app.inject({ method: 'PUT', url: '/api/sim/chaos', cookies, payload: { system: 'wms', accountId: wms.id, settings: {} } });
  expect(withAccount.json()).toEqual({ error: 'global_system' });
});
