import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { EarlyEventError } from '../../src/workflows/engine.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { canonical, deliver, happy, intake, orderState, partialPack, pump, stock, types } from '../helpers/flow.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let ids: SeedIds;
let kape: string;
beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
beforeEach(async () => {
  ids = await resetAndSeed(owner, db);
  kape = ids.tenants['kape-tayo'];
});
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

const start = (over = {}) => intake(db, kape, canonical(over));

test('happy path: every command in order, order shipped, stock consumed', async () => {
  const { orderId } = await start();
  const cmds = await pump(db);
  expect(types(cmds)).toEqual(['wms.submit', 'carrier.label', 'wms.label', 'channel.fulfill']);
  expect(cmds[0]!.payload).toMatchObject({ clientCode: 'KAPE', externalRef: `${orderId}-1`, lines: [{ sku: 'KAPE-0001', qty: 2 }] });
  expect(cmds[3]!.payload).toMatchObject({ lines: [{ channelSku: 'KT-ARABICA-250', qty: 2 }], trackingNumber: 'BX0000000001' });
  const s = await orderState(db, orderId);
  expect(s.order.status).toBe('shipped');
  expect(s.run.state).toBe('completed');
  expect(await stock(db, kape, 'KAPE-0001')).toEqual({ on_hand: 118, reserved: 0 });
});

test('a partial shipment sends the backordered units as a second shipment', async () => {
  const { orderId } = await start({ lines: [{ channelSku: 'KT-ARABICA-250', qty: 3, unitPriceMinor: 45000 }] });
  const cmds = await pump(db, { ...happy, 'wms.submit': partialPack });
  expect(types(cmds)).toEqual([
    'wms.submit', 'carrier.label', 'wms.label', 'channel.fulfill',
    'wms.submit', 'carrier.label', 'wms.label', 'channel.fulfill',
  ]);
  expect(cmds[3]!.payload.lines).toEqual([{ channelSku: 'KT-ARABICA-250', qty: 1 }]);
  expect(cmds[4]!.payload).toMatchObject({ shipment: 2, externalRef: `${orderId}-2`, lines: [{ sku: 'KAPE-0001', qty: 2 }] });
  const s = await orderState(db, orderId);
  expect(s.order.status).toBe('shipped');
  expect(s.ctx.shipments).toHaveLength(2);
  expect(await stock(db, kape, 'KAPE-0001')).toEqual({ on_hand: 117, reserved: 0 });
});

test('between the two shipments the order is partially shipped', async () => {
  const { orderId } = await start({ lines: [{ channelSku: 'KT-ARABICA-250', qty: 2, unitPriceMinor: 45000 }] });
  await pump(db, { ...happy, 'wms.submit': (p) => (p.shipment === 1 ? partialPack(p) : []) });
  expect((await orderState(db, orderId)).order.status).toBe('partially_shipped');
});

test.each([
  ['an unmapped SKU', { lines: [{ channelSku: 'KT-MYSTERY', qty: 1, unitPriceMinor: 100 }] }, 'unmapped_sku'],
  ['a bad postal code', { shipTo: { ...canonical().shipTo, postalCode: 'ABC' } }, 'invalid_address'],
  ['no stock', { lines: [{ channelSku: 'KT-TUMBLER', qty: 999, unitPriceMinor: 100 }] }, 'insufficient_stock'],
])('%s holds the order and reserves nothing', async (_name, over, reason) => {
  const { orderId } = await start(over);
  expect(await pump(db)).toEqual([]);
  const s = await orderState(db, orderId);
  expect(s.order).toMatchObject({ status: 'on_hold', hold_reason: reason });
  expect(s.run.state).toBe('held');
  const reserved = await withScope(db, { kind: 'system' }, (tx) => tx.selectFrom('inventory_reservations').select('id').execute());
  expect(reserved).toHaveLength(0);
});

test('resume after adding the missing mapping continues from the held step', async () => {
  const { orderId, runId } = await start({ lines: [{ channelSku: 'KT-NEW', qty: 1, unitPriceMinor: 100 }] });
  await pump(db);
  await withScope(db, { kind: 'system' }, (tx) =>
    tx.insertInto('sku_mappings').values({ tenant_id: kape, channel: 'shopify', channel_sku: 'KT-NEW', warehouse_sku: 'KAPE-0003' }).execute(),
  );
  await deliver(db, 'workflow.resume', { runId });
  expect(types(await pump(db))).toEqual(['wms.submit', 'carrier.label', 'wms.label', 'channel.fulfill']);
  expect((await orderState(db, orderId)).order.status).toBe('shipped');
});

test('the warehouse rejecting a SKU holds the order', async () => {
  const { orderId } = await start();
  await pump(db, { ...happy, 'wms.submit': (p) => [['wms.rejected', { runId: p.runId, shipment: p.shipment, error: 'unknown_sku', skus: ['KAPE-0001'] }]] });
  expect((await orderState(db, orderId)).order).toMatchObject({ status: 'on_hold', hold_reason: 'wms_rejected:unknown_sku' });
});

test('a duplicate wms.shipped is ignored', async () => {
  const { orderId, runId } = await start();
  await pump(db, { ...happy, 'channel.fulfill': () => [] });
  const before = await orderState(db, orderId);
  expect(await deliver(db, 'wms.shipped', { runId, shipment: 1, wmsOrderId: 'wms-1', trackingNumber: 'x' })).toBe('ignored');
  expect((await orderState(db, orderId)).run.version).toBe(before.run.version);
  expect(await stock(db, kape, 'KAPE-0001')).toEqual({ on_hand: 118, reserved: 0 });
});

test('an early wms.packed is retried later, not applied', async () => {
  const { runId } = await start();
  await pump(db, { ...happy, 'wms.submit': () => [] });
  await expect(deliver(db, 'wms.packed', { runId, shipment: 1, wmsOrderId: 'w', packed: {} })).rejects.toBeInstanceOf(EarlyEventError);
});

test('an event for an earlier shipment is ignored', async () => {
  const { runId } = await start({ lines: [{ channelSku: 'KT-ARABICA-250', qty: 2, unitPriceMinor: 45000 }] });
  await pump(db, { ...happy, 'wms.submit': (p) => (p.shipment === 1 ? partialPack(p) : []) });
  expect(await deliver(db, 'wms.accepted', { runId, shipment: 1, wmsOrderId: 'old' })).toBe('ignored');
});

test('two events for one run at the same moment apply one after the other', async () => {
  const { orderId, runId } = await start();
  await pump(db, { ...happy, 'wms.submit': () => [] });
  const v = (await orderState(db, orderId)).run.version;
  const [a, b] = await Promise.all([
    deliver(db, 'wms.accepted', { runId, shipment: 1, wmsOrderId: 'w1' }),
    deliver(db, 'wms.accepted', { runId, shipment: 1, wmsOrderId: 'w1' }),
  ]);
  expect([a, b].sort()).toEqual(['applied', 'ignored']);
  expect((await orderState(db, orderId)).run.version).toBe(v + 1);
});

test('an event without a valid runId is permanent (parked, not retried)', async () => {
  await expect(deliver(db, 'wms.accepted', { runId: 'nope' })).rejects.toThrow(/runId/);
  await expect(deliver(db, 'wms.accepted', { runId: '00000000-0000-4000-8000-000000000000' })).rejects.toThrow(/no fulfillment run/);
});

test('the courier gets the cash to collect and the note; the warehouse gets neither', async () => {
  await start({ paymentMethod: 'cod', codAmountMinor: 90000, deliveryNotes: 'Blue gate' });
  const cmds = await pump(db);
  expect(cmds[1]).toMatchObject({ type: 'carrier.label', payload: { codAmountMinor: 90000, deliveryNotes: 'Blue gate' } });
  expect(JSON.stringify(cmds[0]!.payload)).not.toMatch(/codAmountMinor|Blue gate/);
});

test('without COD or a note, the label request has neither', async () => {
  await start();
  const label = (await pump(db))[1]!;
  expect(label.payload).not.toHaveProperty('codAmountMinor');
  expect(label.payload).not.toHaveProperty('deliveryNotes');
});

test('a split order collects each parcel\'s share, and the shares add up', async () => {
  // 3 units: 1 now, 2 backordered. 100001 does not divide by 3.
  await start({ lines: [{ channelSku: 'KT-ARABICA-250', qty: 3, unitPriceMinor: 45000 }], paymentMethod: 'cod', codAmountMinor: 100001 });
  const labels = (await pump(db, { ...happy, 'wms.submit': partialPack })).filter((c) => c.type === 'carrier.label');
  expect(labels.map((c) => c.payload.codAmountMinor)).toEqual([33334, 66667]);
});
