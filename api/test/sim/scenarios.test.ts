import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { SCENARIOS } from '../../src/sim/scenarios.js';
import { appWithDb, sessionCookie } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';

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

test.each(Object.entries(SCENARIOS))('%s sets chaos that expires after its duration', async (name, s) => {
  const cookies = await sessionCookie(app, 'support@pantalan.test');
  const before = Date.now();
  const r = await app.inject({ method: 'POST', url: `/api/sim/scenarios/${name}`, cookies });
  expect(r.statusCode).toBe(202);
  const [chaos] = await db.selectFrom('sim.chaos').selectAll().execute();
  const ttl = chaos!.expires_at.getTime() - before;
  expect(ttl).toBeGreaterThanOrEqual(s.durationSeconds * 1000 - 1000);
  expect(ttl).toBeLessThanOrEqual(s.durationSeconds * 1000 + 5000);
  expect(Date.parse(r.json().endsAt)).toBeCloseTo(chaos!.expires_at.getTime(), -4);
  const audited = await withScope(db, { kind: 'system' }, (tx) => tx.selectFrom('audit_log').select('action').where('action', '=', 'sim.scenario_started').execute());
  expect(audited).toHaveLength(1);
});

test('wms-unknown-sku makes the next generated order carry the rejected SKU', async () => {
  const cookies = await sessionCookie(app, 'engineer@pantalan.test');
  await app.inject({ method: 'POST', url: '/api/sim/scenarios/wms-unknown-sku', cookies });
  const state = await db.selectFrom('sim.generator_state').select('next_order').executeTakeFirstOrThrow();
  expect(state.next_order).toEqual({ tenant: 'kape-tayo', system: 'shopify', warehouseSku: 'KAPE-0003' });
});

test('an unknown scenario → 404; a client → 403', async () => {
  const staff = await sessionCookie(app, 'support@pantalan.test');
  expect((await app.inject({ method: 'POST', url: '/api/sim/scenarios/meteor', cookies: staff })).statusCode).toBe(404);
  const client = await sessionCookie(app, 'client@kapetayo.test');
  expect((await app.inject({ method: 'POST', url: '/api/sim/scenarios/shopify-outage', cookies: client })).statusCode).toBe(403);
  expect((await app.inject({ url: '/api/sim/scenarios', cookies: staff })).json().items).toHaveLength(4);
});

test('status shows active chaos and scenarios; clients may send heartbeats', async () => {
  const staff = await sessionCookie(app, 'engineer@pantalan.test');
  await app.inject({ method: 'POST', url: '/api/sim/scenarios/carrier-429-storm', cookies: staff });
  const client = await sessionCookie(app, 'client@kapetayo.test');
  expect((await app.inject({ method: 'POST', url: '/api/sim/heartbeat', cookies: client })).statusCode).toBe(204);
  const s = (await app.inject({ url: '/api/sim/status', cookies: staff })).json();
  expect(s).toMatchObject({ generator: 'on', lastHeartbeatAt: expect.any(String), scenarios: [{ scenario: 'carrier-429-storm' }] });
  expect(s.chaos).toHaveLength(1);
});
