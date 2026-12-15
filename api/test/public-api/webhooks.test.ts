import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { openSecrets } from '../../src/connections/crypto.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { appWithDb } from '../helpers/app.js';
import { testConfig } from '../helpers/config.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { canonical, intake } from '../helpers/flow.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let ids: SeedIds;
let app: FastifyInstance;
const sys = { kind: 'system' } as const;
let n = 0;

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

type Slug = keyof SeedIds['apiKeys'];
const headers = (slug: Slug, idem = true) => ({ authorization: `Bearer ${ids.apiKeys[slug]}`, ...(idem ? { 'idempotency-key': `k-${++n}` } : {}) });
const create = (payload: object, slug: Slug = 'kape-tayo', on = app) => on.inject({ method: 'POST', url: '/v1/webhooks', headers: headers(slug), payload });
const sub = { url: 'https://hooks.kapetayo.example/daloy', events: ['order.shipped', 'tracking.updated'] };

test('create returns the secret once; it is sealed at rest and never listed', async () => {
  const r = await create(sub);
  expect(r.statusCode).toBe(201);
  const body = r.json();
  expect(body.secret).toMatch(/^whsec_/);
  expect(body).toMatchObject({ url: sub.url, events: sub.events, enabled: true });

  const row = await withScope(db, sys, (tx) => tx.selectFrom('webhook_subscriptions').selectAll().where('id', '=', body.id).executeTakeFirstOrThrow());
  expect(row.secret_sealed).not.toContain(body.secret);
  expect(openSecrets(testConfig().secretsKey, row.secret_sealed).secret).toBe(body.secret);

  const list = await app.inject({ method: 'GET', url: '/v1/webhooks', headers: headers('kape-tayo', false) });
  expect(list.body).not.toContain(body.secret);
  const one = await app.inject({ method: 'GET', url: `/v1/webhooks/${body.id}`, headers: headers('kape-tayo', false) });
  expect(one.json()).not.toHaveProperty('secret');
});

test('a private or plain-http URL → 422 url_not_allowed (production settings)', async () => {
  const c = testConfig();
  const strict = await appWithDb(db, { config: { ...c, publicApi: { ...c.publicApi, webhookAllowPrivate: false } } });
  try {
    for (const url of ['http://169.254.169.254/latest', 'https://127.0.0.1/x', 'https://localhost:8030/api/orders']) {
      const r = await create({ ...sub, url }, 'kape-tayo', strict);
      expect(r.statusCode, url).toBe(422);
      expect(r.json()).toMatchObject({ error: 'url_not_allowed' });
    }
  } finally {
    await strict.close();
  }
});

test('an unknown event name → 400 invalid_request', async () => {
  const r = await create({ ...sub, events: ['order.exploded'] });
  expect(r.statusCode).toBe(400);
  expect(r.json()).toMatchObject({ error: 'invalid_request' });
});

test('the 11th subscription → 422 too_many_subscriptions', async () => {
  for (let i = 0; i < 10; i++) expect((await create({ ...sub, url: `${sub.url}/${i}` })).statusCode).toBe(201);
  const r = await create({ ...sub, url: `${sub.url}/x` });
  expect(r.statusCode).toBe(422);
  expect(r.json()).toMatchObject({ error: 'too_many_subscriptions' });
});

test("another brand cannot read, change or delete a subscription", async () => {
  const { id } = (await create(sub)).json();
  const h = headers('banig-home', false);
  expect((await app.inject({ method: 'GET', url: `/v1/webhooks/${id}`, headers: h })).statusCode).toBe(404);
  expect((await app.inject({ method: 'PATCH', url: `/v1/webhooks/${id}`, headers: h, payload: { enabled: false } })).statusCode).toBe(404);
  expect((await app.inject({ method: 'DELETE', url: `/v1/webhooks/${id}`, headers: h })).statusCode).toBe(404);
  expect((await app.inject({ method: 'GET', url: `/v1/webhooks/${id}/deliveries`, headers: h })).statusCode).toBe(404);
  const list = await app.inject({ method: 'GET', url: '/v1/webhooks', headers: h });
  expect(list.json().data).toEqual([]);
});

test('rotate-secret replaces the sealed secret', async () => {
  const created = (await create(sub)).json();
  const r = await app.inject({ method: 'POST', url: `/v1/webhooks/${created.id}/rotate-secret`, headers: headers('kape-tayo') });
  expect(r.statusCode).toBe(200);
  const { secret } = r.json();
  expect(secret).not.toBe(created.secret);
  const row = await withScope(db, sys, (tx) => tx.selectFrom('webhook_subscriptions').select('secret_sealed').where('id', '=', created.id).executeTakeFirstOrThrow());
  expect(openSecrets(testConfig().secretsKey, row.secret_sealed).secret).toBe(secret);
});

test('PATCH re-enable clears the failure count; DELETE → 204', async () => {
  const { id } = (await create(sub)).json();
  await withScope(db, sys, (tx) =>
    tx.updateTable('webhook_subscriptions').set({ enabled: false, disabled_reason: 'x', consecutive_failures: 20 }).where('id', '=', id).execute(),
  );
  const r = await app.inject({ method: 'PATCH', url: `/v1/webhooks/${id}`, headers: headers('kape-tayo', false), payload: { enabled: true } });
  expect(r.json()).toMatchObject({ enabled: true, disabledReason: null });
  const row = await withScope(db, sys, (tx) => tx.selectFrom('webhook_subscriptions').select('consecutive_failures').where('id', '=', id).executeTakeFirstOrThrow());
  expect(row.consecutive_failures).toBe(0);
  expect((await app.inject({ method: 'DELETE', url: `/v1/webhooks/${id}`, headers: headers('kape-tayo', false) })).statusCode).toBe(204);
});

test("GET /v1/events lists only the brand's own events, newest first", async () => {
  const a = await intake(db, ids.tenants['kape-tayo'], canonical());
  const b = await intake(db, ids.tenants['kape-tayo'], canonical());
  await intake(db, ids.tenants['banig-home'], canonical({ lines: [{ channelSku: 'BH-BANIG-QUEEN', qty: 1, unitPriceMinor: 1 }] }));
  const r = await app.inject({ method: 'GET', url: '/v1/events', headers: headers('kape-tayo', false) });
  const data = r.json().data as { type: string; data: { orderId: string } }[];
  expect(data.map((e) => e.data.orderId)).toEqual([b.orderId, a.orderId]);
  expect(data.every((e) => e.type === 'order.received')).toBe(true);
});
