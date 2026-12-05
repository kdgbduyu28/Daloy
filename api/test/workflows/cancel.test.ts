import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { canonical, deliver, happy, intake, orderState, pump, stock, types, type Workers } from '../helpers/flow.js';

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

const silent = () => [];
const p1 = (p: Record<string, unknown>) => ({ runId: p.runId, shipment: p.shipment });

interface Case {
  name: string;
  /** Workers for the forward run, chosen to stop at a point. */
  stopAt: Workers;
  /** A reply for a command left in flight, delivered after the cancel. */
  settle?: (runId: string) => [string, object];
  expectCommands: string[];
  status: string;
  onHand: number;
}

const cases: Case[] = [
  { name: 'held (no stock)', stopAt: happy, expectCommands: [], status: 'cancelled', onHand: 40 },
  {
    name: 'submit in flight → waits for the answer, then cancels at the WMS',
    stopAt: { ...happy, 'wms.submit': silent },
    settle: (runId) => ['wms.accepted', { runId, shipment: 1, wmsOrderId: 'wms-1' }],
    expectCommands: ['wms.cancel'],
    status: 'cancelled',
    onHand: 120,
  },
  { name: 'accepted, waiting for packing', stopAt: { ...happy, 'wms.submit': (p) => [happy['wms.submit'](p)[0]!] }, expectCommands: ['wms.cancel'], status: 'cancelled', onHand: 120 },
  {
    name: 'packed, label in flight → waits, then cancels and voids',
    stopAt: { ...happy, 'carrier.label': silent },
    settle: (runId) => ['carrier.labelled', { runId, shipment: 1, trackingNumber: 'BX1', labelUrl: 'u', service: 'STANDARD', amountMinor: 1 }],
    expectCommands: ['wms.cancel', 'carrier.void'],
    status: 'cancelled',
    onHand: 120,
  },
  {
    name: 'label attach in flight',
    stopAt: { ...happy, 'wms.label': silent },
    settle: (runId) => ['wms.labelled', { runId, shipment: 1, wmsOrderId: 'wms-1' }],
    expectCommands: ['wms.cancel', 'carrier.void'],
    status: 'cancelled',
    onHand: 120,
  },
  { name: 'labelled, waiting to ship', stopAt: { ...happy, 'wms.label': (p) => [happy['wms.label'](p)[0]!] }, expectCommands: ['wms.cancel', 'carrier.void'], status: 'cancelled', onHand: 120 },
  {
    name: 'shipped, channel update in flight → return expected, nothing undone',
    stopAt: { ...happy, 'channel.fulfill': silent },
    settle: (runId) => ['channel.fulfilled', { runId, shipment: 1 }],
    expectCommands: [],
    status: 'return_expected',
    onHand: 118,
  },
  { name: 'completed → return expected', stopAt: happy, expectCommands: [], status: 'return_expected', onHand: 118 },
];

test.each(cases)('cancel when $name', async (c) => {
  const over = c.name.startsWith('held') ? { lines: [{ channelSku: 'KT-TUMBLER', qty: 999, unitPriceMinor: 1 }] } : {};
  const { orderId, runId } = await intake(db, kape, canonical(over));
  await pump(db, c.stopAt);
  await deliver(db, 'order.cancel_requested', { orderId, source: 'channel' });
  const after = types(await pump(db));
  if (c.settle) {
    const [type, payload] = c.settle(runId);
    await deliver(db, type, payload);
  }
  const all = [...after, ...types(await pump(db))];
  expect(all).toEqual(c.expectCommands);
  const s = await orderState(db, orderId);
  expect(s.order.status).toBe(c.status);
  const sku = c.name.startsWith('held') ? 'KAPE-0004' : 'KAPE-0001';
  expect(await stock(db, kape, sku)).toEqual({ on_hand: c.onHand, reserved: 0 });
});

test('a cancel from staff also tells the channel', async () => {
  const { orderId } = await intake(db, kape, canonical());
  await pump(db, { ...happy, 'wms.submit': (p) => [happy['wms.submit'](p)[0]!] });
  await deliver(db, 'order.cancel_requested', { orderId, source: 'staff', reason: 'customer called' });
  const cmds = await pump(db);
  expect(types(cmds)).toEqual(['wms.cancel', 'channel.cancel']);
  expect(cmds[1]!.payload).toMatchObject({ channel: 'shopify', reason: 'customer called' });
});

test('the race: the parcel ships before the WMS cancel lands → shipped, return expected, label kept', async () => {
  const { orderId, runId } = await intake(db, kape, canonical());
  await pump(db, { ...happy, 'wms.label': (p) => [happy['wms.label'](p)[0]!] });
  await deliver(db, 'order.cancel_requested', { orderId, source: 'channel' });
  const raceWorkers: Workers = {
    ...happy,
    'wms.cancel': (p) => [
      ['wms.shipped', { ...p1(p), wmsOrderId: 'wms-1', trackingNumber: 'BX0000000001' }],
      ['wms.cancel_failed', { ...p1(p), wmsOrderId: 'wms-1', error: 'already_shipped' }],
    ],
  };
  const cmds = types(await pump(db, raceWorkers));
  expect(cmds).toEqual(['wms.cancel', 'channel.fulfill']);
  const s = await orderState(db, orderId);
  expect(s.order.status).toBe('return_expected');
  expect(s.run.state).toBe('completed');
  expect(await stock(db, kape, 'KAPE-0001')).toEqual({ on_hand: 118, reserved: 0 });
  void runId;
});

test('the race the other way: cancelled at the WMS, a late wms.shipped changes nothing', async () => {
  const { orderId, runId } = await intake(db, kape, canonical());
  await pump(db, { ...happy, 'wms.label': (p) => [happy['wms.label'](p)[0]!] });
  await deliver(db, 'order.cancel_requested', { orderId, source: 'channel' });
  await pump(db);
  expect(await deliver(db, 'wms.shipped', { runId, shipment: 1, wmsOrderId: 'wms-1', trackingNumber: 'x' })).toBe('ignored');
  expect((await orderState(db, orderId)).order.status).toBe('cancelled');
});

test('a second cancel is ignored', async () => {
  const { orderId } = await intake(db, kape, canonical());
  await pump(db, { ...happy, 'wms.submit': silent });
  await deliver(db, 'order.cancel_requested', { orderId, source: 'channel' });
  expect(await deliver(db, 'order.cancel_requested', { orderId, source: 'channel' })).toBe('ignored');
});

test('cancel during the second shipment cancels only that one; the first stays shipped', async () => {
  const { orderId } = await intake(db, kape, canonical({ lines: [{ channelSku: 'KT-ARABICA-250', qty: 2, unitPriceMinor: 45000 }] }));
  const { partialPack } = await import('../helpers/flow.js');
  await pump(db, { ...happy, 'wms.submit': (p) => (p.shipment === 1 ? partialPack(p) : [happy['wms.submit'](p)[0]!]) });
  await deliver(db, 'order.cancel_requested', { orderId, source: 'channel' });
  const cmds = await pump(db);
  expect(types(cmds)).toEqual(['wms.cancel']);
  expect(cmds[0]!.payload).toMatchObject({ shipment: 2 });
  expect((await orderState(db, orderId)).order.status).toBe('cancelled');
  expect(await stock(db, kape, 'KAPE-0001')).toEqual({ on_hand: 119, reserved: 0 });
});
