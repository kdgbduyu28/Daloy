import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { pollAll } from '../../src/inbound/polls.js';
import { syncInventory } from '../../src/inventory/sync.js';
import { setChaos } from '../../src/sim/chaos.js';
import { cancelChannelOrder, createChannelOrder } from '../../src/sim/channels.js';
import { createPurchaseOrder } from '../../src/sim/retailer/store.js';
import { appDb, ownerDb } from '../helpers/db.js';
import { advance, drain, startLive, type Live } from '../helpers/live.js';
import { customer, simAccount } from '../helpers/sim.js';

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
const order = () => sys((tx) => tx.selectFrom('orders').selectAll().executeTakeFirstOrThrow());
const simOrder = (id: string) => db.selectFrom('sim.orders').selectAll().where('external_id', '=', id).executeTakeFirstOrThrow();

test('Shopify order → webhook → warehouse → label → shipped → fulfilled in Shopify, with tracking', async () => {
  const shop = await simAccount(db, 'shopify', 'kape-tayo');
  const ref = await createChannelOrder(db, shop.id, { lines: [{ channelSku: 'KT-ARABICA-250', qty: 2 }], customer }, live.now);
  await drain(live);
  expect(live.commands).toEqual(['partner.webhook', 'wms.submit']);
  await advance(live, 8);
  expect(live.failures).toEqual([]);
  expect((await order()).status).toBe('shipped');
  expect(live.commands).toEqual(expect.arrayContaining(['carrier.label', 'wms.label', 'channel.fulfill']));
  const fulfilled = (await simOrder(ref.externalId)).payload as { fulfillments: { trackingNumber: string }[] };
  expect(fulfilled.fulfillments).toHaveLength(1);
  expect(fulfilled.fulfillments[0]!.trackingNumber).toMatch(/^BX\d{10}$/);
  const tracking = await sys((tx) => tx.selectFrom('tracking').selectAll().execute());
  expect(tracking.map((t) => t.status)).toEqual([expect.stringMatching(/picked_up|in_transit/)]);
});

test('Palengke order arrives by polling and ships; the marketplace is told the tracking number', async () => {
  const shop = await simAccount(db, 'palengke', 'lakad');
  const ref = await createChannelOrder(db, shop.id, { lines: [{ channelSku: 'LK-TOTE', qty: 1 }], customer }, live.now);
  await pollAll(live.deps);
  await drain(live);
  await advance(live, 8);
  expect(live.failures).toEqual([]);
  expect((await order()).status).toBe('shipped');
  expect((await simOrder(ref.externalId)).status).toBe('SHIPPED');
});

test('Sari purchase order (SOAP) ships and a ship notice with PO line numbers is accepted', async () => {
  const feed = await simAccount(db, 'retailer', 'banig-home');
  await createPurchaseOrder(db, feed.id, [{ channelSku: 'BH-BASKET-SM', qty: 2 }], live.now);
  await drain(live);
  await advance(live, 8);
  expect(live.failures).toEqual([]);
  expect((await order()).status).toBe('shipped');
  const po = await db.selectFrom('sim.orders').select('payload').where('account_id', '=', feed.id).executeTakeFirstOrThrow();
  expect((po.payload as { shipNotices: { lines: { lineNo: number; qtyShipped: number }[] }[] }).shipNotices).toMatchObject([{ lines: [{ lineNo: 1, qtyShipped: 2 }] }]);
});

test('a partial shipment from the warehouse goes out as two parcels, both fulfilled', async () => {
  await setChaos(db, 'wms', null, { partialShipmentRate: 1 }, 3600);
  const shop = await simAccount(db, 'shopify', 'kape-tayo');
  const ref = await createChannelOrder(db, shop.id, { lines: [{ channelSku: 'KT-ARABICA-250', qty: 2 }], customer }, live.now);
  await drain(live);
  await advance(live, 8);
  expect((await order()).status).toBe('partially_shipped');
  await setChaos(db, 'wms', null, {}, 1);
  await advance(live, 8);
  expect(live.failures).toEqual([]);
  expect((await order()).status).toBe('shipped');
  // The simulated shop fulfils whole orders: the second parcel's "already fulfilled" counts as done.
  expect(((await simOrder(ref.externalId)).payload as { fulfillments: unknown[] }).fulfillments).toHaveLength(1);
  expect(live.commands.filter((c) => c === 'channel.fulfill')).toHaveLength(2);
});

test('the shopper cancels in Shopify after packing → cancelled at the WMS, label voided, stock released', async () => {
  const shop = await simAccount(db, 'shopify', 'kape-tayo');
  const ref = await createChannelOrder(db, shop.id, { lines: [{ channelSku: 'KT-ARABICA-250', qty: 1 }], customer }, live.now);
  await drain(live);
  // Step until the label is attached at the warehouse: packed, waiting to ship.
  for (let i = 0; i < 10 && !live.commands.includes('wms.label'); i++) await advance(live, 1);
  expect(live.commands).toContain('wms.label');
  expect(await db.selectFrom('sim.wms_orders').select('status').execute()).toEqual([{ status: 'labelled' }]);
  await cancelChannelOrder(db, shop.id, ref.externalId, live.now);
  await drain(live);
  await advance(live, 3);
  expect(live.failures).toEqual([]);
  expect((await order()).status).toBe('cancelled');
  expect(live.commands).toEqual(expect.arrayContaining(['wms.cancel', 'carrier.void']));
  expect(live.commands).not.toContain('channel.cancel'); // the channel cancelled it: no need to tell it
  const lvl = await sys((tx) => tx.selectFrom('inventory_levels').select('reserved').where('warehouse_sku', '=', 'KAPE-0001').executeTakeFirstOrThrow());
  expect(lvl.reserved).toBe(0);
  const labels = await db.selectFrom('sim.shipments').select('status').execute();
  expect(labels.map((l) => l.status)).toEqual(['voided']);
  const wmsOrders = await db.selectFrom('sim.wms_orders').select('status').execute();
  expect(wmsOrders.map((w) => w.status)).toEqual(['cancelled']);
});

test('a warehouse SKU the WMS does not know holds the order with the reason', async () => {
  await setChaos(db, 'wms', null, { rejectSkus: ['KAPE-0001'] }, 3600);
  const shop = await simAccount(db, 'shopify', 'kape-tayo');
  await createChannelOrder(db, shop.id, { lines: [{ channelSku: 'KT-ARABICA-250', qty: 1 }], customer }, live.now);
  await drain(live);
  expect(await order()).toMatchObject({ status: 'on_hold', hold_reason: 'wms_rejected:unknown_sku' });
});

test('a WMS outage fails the command transiently and records it on the connection', async () => {
  await setChaos(db, 'wms', null, { errorRate: 1 }, 3600);
  const shop = await simAccount(db, 'shopify', 'kape-tayo');
  await createChannelOrder(db, shop.id, { lines: [{ channelSku: 'KT-ARABICA-250', qty: 1 }], customer }, live.now);
  await drain(live);
  expect(live.failures.map((f) => f.error.name)).toEqual(['PartnerTransientError']);
});

test('inventory sync pushes changed stock to each channel once, then nothing until it changes', async () => {
  const kape = live.ids.tenants['kape-tayo'];
  const first = await syncInventory(live.deps, { tenantId: kape });
  expect(first.pushes).toBeGreaterThan(0);
  await drain(live);
  expect(live.failures).toEqual([]);
  expect((await syncInventory(live.deps, { tenantId: kape })).pushes).toBe(0);
  const shop = await simAccount(db, 'shopify', 'kape-tayo');
  const stock = await db.selectFrom('sim.channel_stock').selectAll().where('account_id', '=', shop.id).where('sku', '=', 'KT-ARABICA-250').executeTakeFirstOrThrow();
  expect(stock.available).toBe(120);
  await sys((tx) => tx.updateTable('inventory_levels').set({ safety_buffer: 5 }).where('tenant_id', '=', kape).where('warehouse_sku', '=', 'KAPE-0001').execute());
  const third = await syncInventory(live.deps, { tenantId: kape });
  expect(third.pushes).toBe(2); // Shopify and Palengke
});

test('a dead letter raises a critical alert', async () => {
  const { insertDeadLetter } = await import('../../src/messaging/parking.js');
  const { newEnvelope } = await import('../../src/messaging/envelope.js');
  await sys((tx) => insertDeadLetter(tx, 'daloy.wms.submit', { ...newEnvelope('wms.submit', {}), failures: [{ at: 'x', error: 'boom', attempt: 1 }] } as never));
  const alerts = await sys((tx) => tx.selectFrom('alerts').selectAll().execute());
  expect(alerts).toMatchObject([{ severity: 'critical', kind: 'dead_letter' }]);
});
