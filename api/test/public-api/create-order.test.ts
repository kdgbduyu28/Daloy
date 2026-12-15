import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { appWithDb } from '../helpers/app.js';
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

const body = (over: Record<string, unknown> = {}) => ({
  reference: 'B2B-1001',
  customer: { name: 'Cafe Uno' },
  shipTo: { name: 'Cafe Uno', line1: '5 Katipunan Ave.', city: 'Quezon City', province: 'Metro Manila', postalCode: '1108', country: 'PH' },
  lines: [{ sku: 'KAPE-0001', qty: 12, unitPriceMinor: 40000 }],
  currency: 'PHP',
  ...over,
});

const post = (payload: object, key: string | null = 'k-1') =>
  app.inject({
    method: 'POST',
    url: '/v1/orders',
    headers: { authorization: `Bearer ${ids.apiKeys['kape-tayo']}`, ...(key === null ? {} : { 'idempotency-key': key }) },
    payload,
  });

const orders = () => withScope(db, sys, (tx) => tx.selectFrom('orders').select(['id', 'channel', 'tenant_id']).execute());

test('POST without an Idempotency-Key → 400 idempotency_key_required', async () => {
  const r = await post(body(), null);
  expect(r.statusCode).toBe(400);
  expect(r.json()).toMatchObject({ error: 'idempotency_key_required' });
  expect(await orders()).toEqual([]);
});

test('a valid POST creates an api order, starts its run and queues workflow.advance', async () => {
  const r = await post(body());
  expect(r.statusCode).toBe(201);
  const o = r.json();
  expect(o).toMatchObject({ reference: 'B2B-1001', channel: 'api', status: 'received', totalMinor: 480000 });
  const rows = await orders();
  expect(rows).toEqual([{ id: o.id, channel: 'api', tenant_id: ids.tenants['kape-tayo'] }]);
  const run = await withScope(db, sys, (tx) => tx.selectFrom('workflow_runs').select('id').where('subject_id', '=', o.id).execute());
  expect(run).toHaveLength(1);
  const outbox = await withScope(db, sys, (tx) => tx.selectFrom('outbox').select('routing_key').execute());
  expect(outbox.map((x) => x.routing_key)).toContain(`workflow.advance.${ids.tenants['kape-tayo']}`);
});

test('the same key and body again replays the first response', async () => {
  const a = await post(body());
  const b = await post(body());
  expect(b.statusCode).toBe(201);
  expect(b.json()).toEqual(a.json());
  expect(b.headers['idempotent-replayed']).toBe('true');
  expect(await orders()).toHaveLength(1);
});

test('the same key with a different body → 422 idempotency_key_reused', async () => {
  await post(body());
  const r = await post(body({ reference: 'B2B-1002' }));
  expect(r.statusCode).toBe(422);
  expect(r.json()).toMatchObject({ error: 'idempotency_key_reused' });
  expect(await orders()).toHaveLength(1);
});

test('two identical requests at once create one order', async () => {
  const [a, b] = await Promise.all([post(body()), post(body())]);
  expect(a.statusCode).toBe(201);
  expect(b.statusCode).toBe(201);
  expect(a.json().id).toBe(b.json().id);
  expect(await orders()).toHaveLength(1);
});

test('a new key with a used reference → 409 duplicate_reference', async () => {
  const a = await post(body(), 'k-1');
  const r = await post(body(), 'k-2');
  expect(r.statusCode).toBe(409);
  expect(r.json()).toMatchObject({ error: 'duplicate_reference', orderId: a.json().id });
});

test('an unknown SKU → 422 unknown_sku and nothing stored', async () => {
  const r = await post(body({ lines: [{ sku: 'NOPE-1', qty: 1, unitPriceMinor: 1 }] }));
  expect(r.statusCode).toBe(422);
  expect(r.json()).toMatchObject({ error: 'unknown_sku', skus: ['NOPE-1'] });
  expect(await orders()).toEqual([]);
  // The failed request left no key behind: the same key works once the body is fixed.
  expect((await post(body())).statusCode).toBe(201);
});

test("another brand's SKU is unknown to this brand", async () => {
  const r = await post(body({ lines: [{ sku: 'BANIG-0001', qty: 1, unitPriceMinor: 1 }] }));
  expect(r.statusCode).toBe(422);
});

test('an extra property → 400 invalid_request', async () => {
  const r = await post({ ...body(), discount: 5 });
  expect(r.statusCode).toBe(400);
  expect(r.json()).toMatchObject({ error: 'invalid_request' });
});
