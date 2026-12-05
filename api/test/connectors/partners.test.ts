import type { Kysely } from 'kysely';
import { sealSecrets } from '../../src/connections/crypto.js';
import { connectionById, findConnection } from '../../src/connections/store.js';
import * as carrier from '../../src/connectors/carrier.js';
import { PartnerRejectedError, PartnerTransientError, RateLimiter } from '../../src/connectors/http.js';
import * as palengke from '../../src/connectors/palengke.js';
import * as retailer from '../../src/connectors/retailer.js';
import * as shopify from '../../src/connectors/shopify.js';
import * as wms from '../../src/connectors/wms.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { setChaos } from '../../src/sim/chaos.js';
import { appDb, ownerDb } from '../helpers/db.js';
import { canonical } from '../helpers/flow.js';
import { startLive, type Live } from '../helpers/live.js';
import { simAccount } from '../helpers/sim.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let live: Live;
beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
beforeEach(async () => {
  live = await startLive(db, owner);
});
afterEach(async () => {
  await live.close();
});
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

const sys = <T>(fn: Parameters<typeof withScope<T>>[2]) => withScope(db, { kind: 'system' }, fn);
const conn = (system: 'wms' | 'carrier' | 'shopify' | 'palengke' | 'retailer', tenant: string | null = null) =>
  sys((tx) => findConnection(tx, live.deps.secretsKey, system, tenant));
const shipTo = canonical().shipTo;

test('WMS: the same externalRef twice is one warehouse order; an unknown SKU is a rejection, not an error', async () => {
  const c = await conn('wms');
  const o = { clientCode: 'KAPE', externalRef: 'ref-1', channelOrderNumber: '#1', lines: [{ sku: 'KAPE-0001', qty: 1 }], shipTo };
  const a = await wms.submitOrder(c, o);
  const b = await wms.submitOrder(c, o);
  expect(a.ok && b.ok && a.order.id === b.order.id).toBe(true);
  expect(await wms.submitOrder(c, { ...o, externalRef: 'ref-2', lines: [{ sku: 'NOPE-1', qty: 1 }] })).toEqual({ ok: false, error: 'unknown_sku', skus: ['NOPE-1'] });
});

test('WMS: a wrong API key is a permanent failure', async () => {
  const c = await conn('wms');
  await expect(wms.inventory({ ...c, secrets: { apiKey: 'wrong' } }, 'KAPE')).rejects.toBeInstanceOf(PartnerRejectedError);
});

test('courier: cheapest rate, and buying twice with one reference returns the same label', async () => {
  const c = await conn('carrier');
  const parcel = { weightGrams: 600, lengthCm: 20, widthCm: 15, heightCm: 10 };
  const best = carrier.cheapest(await carrier.rates(c, 'KAPE', parcel, shipTo))!;
  expect(best.service).toBe('STANDARD');
  const a = await carrier.buyLabel(c, { clientCode: 'KAPE', service: best.service, parcel, shipTo, reference: 'r-1' });
  const b = await carrier.buyLabel(c, { clientCode: 'KAPE', service: best.service, parcel, shipTo, reference: 'r-1' });
  expect(a.ok && b.ok && a.label.trackingNumber === b.label.trackingNumber).toBe(true);
});

test('courier 429 storm → a transient error carrying Retry-After', async () => {
  await setChaos(db, 'carrier', null, { rateLimitStorm: true }, 3600);
  const c = await conn('carrier');
  const err = await carrier.rates(c, 'KAPE', { weightGrams: 1, lengthCm: 1, widthCm: 1, heightCm: 1 }, shipTo).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(PartnerTransientError);
  expect((err as PartnerTransientError).retryAfterS).toBe(5);
});

test('a truncated (malformed) body is transient, so it is retried', async () => {
  await setChaos(db, 'wms', null, { malformedRate: 1 }, 3600);
  await expect(wms.inventory(await conn('wms'), 'KAPE')).rejects.toBeInstanceOf(PartnerTransientError);
});

test('Shopify: an unknown SKU is a userError, not an exception', async () => {
  const c = await conn('shopify', live.ids.tenants['kape-tayo']);
  expect(await shopify.setInventory(c, 'KT-ARABICA-250', 7)).toEqual({ ok: true });
  expect(await shopify.setInventory(c, 'NOPE', 7)).toMatchObject({ ok: false });
});

test('Palengke: an expired token is refreshed once, saved, and the call goes through', async () => {
  const kape = live.ids.tenants['kape-tayo'];
  const c = await conn('palengke', kape);
  // Our copy is about to expire.
  await sys((tx) =>
    tx.updateTable('connections').set({ secrets: sealSecrets(live.deps.secretsKey, { ...c.secrets, accessTokenExpiresAt: new Date(Date.now() + 1000).toISOString() }) }).where('id', '=', c.id).execute(),
  );
  const r = await sys((tx) => palengke.orderList(tx, live.deps.secretsKey, c.id, Math.floor(Date.now() / 1000) - 3600, Math.floor(Date.now() / 1000), ''));
  expect(r.order_list).toEqual([]);
  const after = await sys((tx) => connectionById(tx, live.deps.secretsKey, c.id));
  expect(after!.secrets.accessToken).not.toBe(c.secrets.accessToken);
  expect(after!.secrets.refreshToken).not.toBe(c.secrets.refreshToken);
  const simCred = (await simAccount(db, 'palengke', 'kape-tayo')).credentials;
  expect(simCred.accessToken).toBe(after!.secrets.accessToken);
});

test('Palengke: two forced refreshes at once use the single-use refresh token only once', async () => {
  const c = await conn('palengke', live.ids.tenants['kape-tayo']);
  const results = await Promise.all(
    [1, 2].map(() => sys((tx) => palengke.ensureFreshToken(tx, live.deps.secretsKey, c.id, { force: true, staleToken: c.secrets.accessToken }))),
  );
  expect(results[0]!.secrets.accessToken).toBe(results[1]!.secrets.accessToken);
  const simCred = (await simAccount(db, 'palengke', 'kape-tayo')).credentials;
  expect(simCred.accessToken).toBe(results[0]!.secrets.accessToken);
});

test('Sari Retail: an unknown PO is a SOAP client fault → permanent', async () => {
  const c = await conn('retailer', live.ids.tenants['banig-home']);
  await expect(retailer.submitShipNotice(c, { poNumber: 'SRG-PO-NOPE', shipDate: '2026-12-05', trackingNumber: 'BX1', lines: [{ lineNo: '1', qtyShipped: 1 }] })).rejects.toThrow(
    /Unknown PONumber/,
  );
});

test('the rate limiter spaces calls beyond the burst', async () => {
  let t = 0;
  const lim = new RateLimiter(() => t);
  for (let i = 0; i < 3; i++) await lim.take('k', 1000, 3);
  const p = lim.take('k', 1000, 3);
  t = 5;
  await p;
});
