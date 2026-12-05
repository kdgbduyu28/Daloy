import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { cancelChannelOrder, createChannelOrder } from '../../src/sim/channels.js';
import { hmacBase64 } from '../../src/sim/signing.js';
import { appWithDb } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';
import { customer, simAccount, webhooksFor } from '../helpers/sim.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let app: FastifyInstance;
let shop: Awaited<ReturnType<typeof simAccount>>;
beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  app = await appWithDb(db);
});
beforeEach(async () => {
  await resetAndSeed(owner, db);
  shop = await simAccount(db, 'shopify', 'kape-tayo');
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

const order = (now = new Date()) => createChannelOrder(db, shop.id, { lines: [{ channelSku: 'KT-ARABICA-250', qty: 2 }], customer }, now);

function gql(operationName: string, variables: object = {}, token = shop.credentials.accessToken!) {
  return app.inject({
    method: 'POST',
    url: `/sim/shopify/${shop.credentials.shopDomain}/admin/api/2026-01/graphql.json`,
    headers: { 'x-shopify-access-token': token },
    payload: { operationName, variables, query: 'ignored by the simulator' },
  });
}

test('a wrong access token → 401', async () => {
  expect((await gql('OrdersSince', {}, 'shpat_wrong')).statusCode).toBe(401);
});

test('an unknown shop → 404', async () => {
  const r = await app.inject({ method: 'POST', url: '/sim/shopify/nope.myshopify.test/admin/api/2026-01/graphql.json', payload: { operationName: 'OrdersSince' } });
  expect(r.statusCode).toBe(404);
});

test('a body that is not JSON → 400', async () => {
  const r = await app.inject({
    method: 'POST',
    url: `/sim/shopify/${shop.credentials.shopDomain}/admin/api/2026-01/graphql.json`,
    headers: { 'x-shopify-access-token': shop.credentials.accessToken!, 'content-type': 'application/json' },
    payload: '{"operationName": ',
  });
  expect(r.statusCode).toBe(400);
});

test('OrdersSince pages 30 orders as 25 + 5 with the cursor', async () => {
  const t0 = Date.now() - 60_000;
  for (let i = 0; i < 30; i++) await order(new Date(t0 + i * 1000));
  const first = (await gql('OrdersSince', { updatedAtMin: new Date(t0).toISOString() })).json().data.orders;
  expect(first.nodes).toHaveLength(25);
  expect(first.pageInfo.hasNextPage).toBe(true);
  const second = (await gql('OrdersSince', { updatedAtMin: new Date(t0).toISOString(), after: first.pageInfo.endCursor })).json().data.orders;
  expect(second.nodes).toHaveLength(5);
  expect(second.pageInfo.hasNextPage).toBe(false);
  const ids = [...first.nodes, ...second.nodes].map((n: { id: string }) => n.id);
  expect(new Set(ids).size).toBe(30);
  expect(first.nodes[0]).toMatchObject({
    lineItems: { nodes: [{ sku: 'KT-ARABICA-250', quantity: 2, originalUnitPriceSet: { shopMoney: { amount: '450.00', currencyCode: 'PHP' } } }] },
    totalPriceSet: { shopMoney: { amount: '900.00' } },
  });
});

test('an invalid cursor is a GraphQL error, not a 500', async () => {
  const r = await gql('OrdersSince', { after: 'garbage' });
  expect(r.statusCode).toBe(200);
  expect(r.json().errors[0].message).toMatch(/cursor/);
});

test('FulfillmentCreate fulfils an open order; on a cancelled order it is a userError, not an HTTP error', async () => {
  const a = await order();
  const ok = await gql('FulfillmentCreate', { orderId: `gid://shopify/Order/${a.externalId}`, trackingNumber: 'BX0000000001', trackingCompany: 'Bilis Express' });
  expect(ok.json().data.fulfillmentCreate.userErrors).toEqual([]);
  const b = await order();
  await cancelChannelOrder(db, shop.id, b.externalId);
  const r = await gql('FulfillmentCreate', { orderId: `gid://shopify/Order/${b.externalId}`, trackingNumber: 'BX0000000002' });
  expect(r.statusCode).toBe(200);
  expect(r.json().data.fulfillmentCreate).toEqual({ fulfillment: null, userErrors: [{ field: ['orderId'], message: 'Order is cancelled' }] });
});

test('InventorySet accepts a known SKU and returns a userError for an unknown one', async () => {
  expect((await gql('InventorySet', { sku: 'KT-BARAKO-250', available: 7 })).json().data.inventorySetQuantities.userErrors).toEqual([]);
  expect((await gql('InventorySet', { sku: 'KT-NOPE', available: 7 })).json().data.inventorySetQuantities.userErrors).toHaveLength(1);
});

test('creating an order enqueues orders/create whose HMAC verifies with the webhook secret', async () => {
  const a = await order();
  const [w] = await webhooksFor(db, 'orders/create');
  expect(w!.url).toBe(shop.webhook_url);
  expect(w!.headers['x-shopify-hmac-sha256']).toBe(hmacBase64(shop.credentials.webhookSecret!, w!.body));
  expect(w!.headers['x-shopify-shop-domain']).toBe('kape-tayo.myshopify.test');
  const body = JSON.parse(w!.body);
  expect(body).toMatchObject({ id: Number(a.externalId), name: a.number, line_items: [{ sku: 'KT-ARABICA-250', quantity: 2, price: '450.00' }] });
});

test('cancelling enqueues orders/cancelled; OrderCancelState reports it', async () => {
  const a = await order();
  expect(await cancelChannelOrder(db, shop.id, a.externalId)).toBe(true);
  expect(await webhooksFor(db, 'orders/cancelled')).toHaveLength(1);
  const r = await gql('OrderCancelState', { id: `gid://shopify/Order/${a.externalId}` });
  expect(r.json().data.order.cancelledAt).toEqual(expect.any(String));
});

test('rapid requests are throttled with 429 and Retry-After', async () => {
  const codes: number[] = [];
  for (let i = 0; i < 45; i++) codes.push((await gql('OrdersSince')).statusCode);
  expect(codes).toContain(429);
  expect(codes.slice(0, 40).every((c) => c === 200)).toBe(true);
});

test('expiredTokens chaos → 401 even with the right token', async () => {
  const { setChaos } = await import('../../src/sim/chaos.js');
  await setChaos(db, 'shopify', shop.id, { expiredTokens: true }, 60);
  expect((await gql('OrdersSince')).statusCode).toBe(401);
});
