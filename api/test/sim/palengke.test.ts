import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { cancelChannelOrder, createChannelOrder } from '../../src/sim/channels.js';
import { palengkeSign } from '../../src/sim/palengke/store.js';
import { appWithDb } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';
import { customer, simAccount } from '../helpers/sim.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let app: FastifyInstance;
let acc: Awaited<ReturnType<typeof simAccount>>;
beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  app = await appWithDb(db);
});
beforeEach(async () => {
  await resetAndSeed(owner, db);
  acc = await simAccount(db, 'palengke', 'kape-tayo');
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

const nowS = () => Math.floor(Date.now() / 1000);
function call(method: 'GET' | 'POST', path: string, query: Record<string, string | number> = {}, opts: { ts?: number; sign?: string; token?: string; body?: object } = {}) {
  const c = acc.credentials;
  const ts = opts.ts ?? nowS();
  const token = opts.token ?? c.accessToken!;
  const sign = opts.sign ?? palengkeSign(c.partnerKey!, c.partnerId!, path, ts, token, c.shopId!);
  const qs = new URLSearchParams({ partner_id: c.partnerId!, timestamp: String(ts), access_token: token, shop_id: c.shopId!, sign, ...Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])) });
  return app.inject({ method, url: `/sim/palengke${path}?${qs}`, payload: opts.body });
}
const list = (opts = {}) => call('GET', '/api/v2/order/get_order_list', { time_from: nowS() - 3600, time_to: nowS() + 60 }, opts);
const refresh = (refreshToken: string) => {
  const c = acc.credentials;
  const ts = nowS();
  const path = '/api/v2/auth/access_token/refresh';
  const qs = new URLSearchParams({ partner_id: c.partnerId!, timestamp: String(ts), sign: palengkeSign(c.partnerKey!, c.partnerId!, path, ts) });
  return app.inject({ method: 'POST', url: `/sim/palengke${path}?${qs}`, payload: { refresh_token: refreshToken, shop_id: c.shopId, partner_id: c.partnerId } });
};
const order = () => createChannelOrder(db, acc.id, { lines: [{ channelSku: 'KT-TUMBLER', qty: 1 }], customer });

test('a valid signature lists orders', async () => {
  const a = await order();
  const r = await list();
  expect(r.statusCode).toBe(200);
  expect(r.json().response.order_list).toEqual([{ order_sn: a.externalId, order_status: 'READY_TO_SHIP', update_time: expect.any(Number) }]);
});

test('order detail carries item SKUs and the recipient', async () => {
  const a = await order();
  const r = await call('GET', '/api/v2/order/get_order_detail', { order_sn_list: a.externalId });
  expect(r.json().response.order_list[0]).toMatchObject({
    order_sn: a.externalId,
    item_list: [{ model_sku: 'KT-TUMBLER', model_quantity_purchased: 1 }],
    recipient_address: { city: 'Quezon City', zipcode: '1100' },
  });
});

test('a bad sign → 403 invalid_sign', async () => {
  const r = await list({ sign: 'deadbeef' });
  expect(r.statusCode).toBe(403);
  expect(r.json().error).toBe('invalid_sign');
});

test('a timestamp 301 s old → 403 invalid_timestamp', async () => {
  const r = await list({ ts: nowS() - 301 });
  expect(r.statusCode).toBe(403);
  expect(r.json().error).toBe('invalid_timestamp');
});

test('a 16-day range → 400 invalid_time_range', async () => {
  const r = await call('GET', '/api/v2/order/get_order_list', { time_from: nowS() - 16 * 86400, time_to: nowS() });
  expect(r.statusCode).toBe(400);
  expect(r.json().error).toBe('invalid_time_range');
});

test('refresh rotates both tokens; the old refresh token then fails', async () => {
  const old = acc.credentials.refreshToken!;
  const r = await refresh(old);
  expect(r.statusCode).toBe(200);
  expect(r.json()).toMatchObject({ access_token: expect.any(String), refresh_token: expect.any(String), expire_in: 14400 });
  expect(r.json().refresh_token).not.toBe(old);
  expect((await refresh(old)).json().error).toBe('invalid_refresh_token');
  acc = await simAccount(db, 'palengke', 'kape-tayo');
  expect((await list()).statusCode).toBe(200);
});

test('an expired access token → 401 token_expired', async () => {
  await db
    .updateTable('sim.accounts')
    .set({ credentials: JSON.stringify({ ...acc.credentials, accessTokenExpiresAt: new Date(Date.now() - 1000).toISOString() }) })
    .where('id', '=', acc.id)
    .execute();
  const r = await list();
  expect(r.statusCode).toBe(401);
  expect(r.json().error).toBe('token_expired');
});

test('ship_order twice → the second is 400 order_already_shipped; a cancelled order cannot ship', async () => {
  const a = await order();
  const ship = (sn: string) => call('POST', '/api/v2/logistics/ship_order', {}, { body: { order_sn: sn, tracking_number: 'BX0000000009' } });
  expect((await ship(a.externalId)).statusCode).toBe(200);
  const again = await ship(a.externalId);
  expect(again.statusCode).toBe(400);
  expect(again.json().error).toBe('order_already_shipped');
  const b = await order();
  await cancelChannelOrder(db, acc.id, b.externalId);
  expect((await ship(b.externalId)).json().error).toBe('order_cancelled');
});

test('update_stock: a known SKU is stored; an unknown one is item_not_found', async () => {
  expect((await call('POST', '/api/v2/product/update_stock', {}, { body: { item_sku: 'KT-TUMBLER', stock: 5 } })).statusCode).toBe(200);
  expect((await call('POST', '/api/v2/product/update_stock', {}, { body: { item_sku: 'NOPE', stock: 5 } })).json().error).toBe('item_not_found');
});
