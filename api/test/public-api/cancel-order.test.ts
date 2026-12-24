import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { scanDeadlines } from '../../src/workflows/scheduler.js';
import { appWithDb } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { canonical, deliver, happy, intake, names, orderState, partialPack, pump, stock, types, type Workers } from '../helpers/flow.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let ids: SeedIds;
let app: FastifyInstance;
let kape: string;
const sys = { kind: 'system' } as const;

beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  app = await appWithDb(db);
});
beforeEach(async () => {
  ids = await resetAndSeed(owner, db);
  kape = ids.tenants['kape-tayo'];
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

const silent = () => [];
const apiOrder = (qty = 2) => intake(db, kape, canonical({ channel: 'api', channelOrderNumber: 'B2B-1', lines: [{ channelSku: 'KAPE-0001', qty, unitPriceMinor: 45000 }] }));
const cancel = (id: string, key: string | null = 'c-1', o: { slug?: keyof SeedIds['apiKeys']; payload?: object } = {}) =>
  app.inject({
    method: 'POST',
    url: `/v1/orders/${id}/cancel`,
    headers: { authorization: `Bearer ${ids.apiKeys[o.slug ?? 'kape-tayo']}`, ...(key === null ? {} : { 'idempotency-key': key }) },
    ...(o.payload ? { payload: o.payload } : {}),
  });
const cancelledEvents = () => withScope(db, sys, (tx) => tx.selectFrom('api_events').select('id').where('type', '=', 'order.cancelled').execute());
/** Stops with the order accepted at the warehouse, waiting to be packed. */
const untilAccepted: Workers = { ...happy, 'wms.submit': (p) => [happy['wms.submit'](p)[0]!] };

test('an order the warehouse does not have yet is cancelled at once, and never starts', async () => {
  const { orderId } = await apiOrder();
  const r = await cancel(orderId);
  expect(r.statusCode).toBe(200);
  expect(r.json()).toMatchObject({ id: orderId, status: 'cancelled' });
  expect(r.json().timeline.map((t: { kind: string }) => t.kind)).toContain('cancel_requested');
  // The workflow.advance queued with the order arrives after the cancel.
  expect(await pump(db)).toEqual([]);
  expect((await orderState(db, orderId)).order.status).toBe('cancelled');
  expect(await cancelledEvents()).toHaveLength(1);
});

test('an order at the warehouse → 202 cancelling, then cancelled there, stock released', async () => {
  const { orderId } = await apiOrder();
  await pump(db, untilAccepted);
  const r = await cancel(orderId, 'c-1', { payload: { reason: 'Buyer changed their mind' } });
  expect(r.statusCode).toBe(202);
  expect(r.json().status).toBe('cancelling');
  expect(await cancelledEvents()).toHaveLength(0);
  // The brand cancelled its own order: nobody has to tell a sales channel.
  expect(types(await pump(db))).toEqual(['wms.cancel']);
  expect((await orderState(db, orderId)).order.status).toBe('cancelled');
  expect(await stock(db, kape, 'KAPE-0001')).toEqual({ on_hand: 120, reserved: 0 });
  expect(await cancelledEvents()).toHaveLength(1);
});

test('an order from another channel can be cancelled too, and staff are told to cancel it there', async () => {
  const { orderId } = await intake(db, kape, canonical());
  await pump(db, untilAccepted);
  expect((await cancel(orderId)).statusCode).toBe(202);
  expect(types(await pump(db))).toEqual(['wms.cancel', 'channel.cancel']);
});

test('a cancel while the submit is in flight stays cancelling until the warehouse answers', async () => {
  const { orderId, runId } = await apiOrder();
  await pump(db, { ...happy, 'wms.submit': silent });
  expect((await cancel(orderId)).json().status).toBe('cancelling');
  await deliver(db, 'wms.accepted', { runId, shipment: 1, wmsOrderId: 'wms-1' });
  expect((await orderState(db, orderId)).order.status).toBe('cancelling');
  expect(types(await pump(db))).toEqual(['wms.cancel']);
  expect((await orderState(db, orderId)).order.status).toBe('cancelled');
});

test('a warehouse that accepts long after the order was cancelled is told to cancel', async () => {
  const { orderId, runId } = await apiOrder();
  await pump(db, { ...happy, 'wms.submit': silent });
  await cancel(orderId);
  const later = new Date(Date.now() + 6 * 60_000);
  expect(await scanDeadlines(db, names, later)).toBe(1);
  await pump(db, happy, { now: later });
  expect((await orderState(db, orderId)).order.status).toBe('cancelled');

  // A retry of wms.submit gets through at last.
  const accepted = { runId, shipment: 1, wmsOrderId: 'wms-late' };
  expect(await deliver(db, 'wms.accepted', accepted)).toBe('applied');
  expect(await deliver(db, 'wms.accepted', accepted)).toBe('ignored');
  const cmds = await pump(db);
  expect(types(cmds)).toEqual(['wms.cancel']);
  expect(cmds[0]!.payload).toMatchObject({ wmsOrderId: 'wms-late' });
  expect((await orderState(db, orderId)).order.status).toBe('cancelled');
  expect(await cancelledEvents()).toHaveLength(1);
});

test('a label bought after the order was cancelled is voided', async () => {
  const { orderId, runId } = await apiOrder();
  await pump(db, { ...happy, 'carrier.label': silent });
  await cancel(orderId);
  const later = new Date(Date.now() + 6 * 60_000);
  await scanDeadlines(db, names, later);
  expect(types(await pump(db, happy, { now: later }))).toEqual(['wms.cancel']);
  await deliver(db, 'carrier.labelled', { runId, shipment: 1, trackingNumber: 'BX9', labelUrl: 'u', service: 'STANDARD', amountMinor: 1 });
  const cmds = await pump(db);
  expect(types(cmds)).toEqual(['carrier.void']);
  expect(cmds[0]!.payload).toMatchObject({ trackingNumber: 'BX9' });
});

test('a warehouse answer that came after the order failed is still undone by a cancel', async () => {
  const { orderId, runId } = await apiOrder();
  const stuck = { ...happy, 'wms.submit': silent };
  await pump(db, stuck);
  for (const m of [6, 12, 18]) {
    const at = new Date(Date.now() + m * 60_000);
    await scanDeadlines(db, names, at);
    await pump(db, stuck, { now: at });
  }
  expect((await orderState(db, orderId)).order.status).toBe('needs_attention');
  await deliver(db, 'wms.accepted', { runId, shipment: 1, wmsOrderId: 'wms-late' });
  expect((await cancel(orderId)).statusCode).toBe(202);
  expect(types(await pump(db))).toEqual(['wms.cancel']);
  expect((await orderState(db, orderId)).order.status).toBe('cancelled');
});

test('a shipped order → 409 already_shipped, and nothing changes', async () => {
  const { orderId } = await apiOrder();
  await pump(db);
  const r = await cancel(orderId);
  expect(r.statusCode).toBe(409);
  expect(r.json()).toMatchObject({ error: 'already_shipped' });
  expect((await orderState(db, orderId)).order.status).toBe('shipped');
  expect(await cancelledEvents()).toHaveLength(0);
});

test('a partly shipped order → 409 already_shipped', async () => {
  const { orderId } = await apiOrder();
  await pump(db, { ...happy, 'wms.submit': (p) => (p.shipment === 1 ? partialPack(p) : []) });
  expect((await orderState(db, orderId)).order.status).toBe('partially_shipped');
  expect((await cancel(orderId)).json()).toMatchObject({ error: 'already_shipped' });
});

test('the parcel left before the cancel landed: 202, then return_expected and never order.cancelled', async () => {
  const { orderId } = await apiOrder();
  await pump(db, { ...happy, 'wms.label': (p) => [happy['wms.label'](p)[0]!] });
  expect((await cancel(orderId)).statusCode).toBe(202);
  await pump(db, { ...happy, 'wms.cancel': (p) => [['wms.cancel_failed', { runId: p.runId, shipment: p.shipment, wmsOrderId: 'wms-1', error: 'already_shipped' }]] });
  // Known to be too late, though the warehouse's own "shipped" has not come yet.
  expect((await cancel(orderId, 'c-2')).statusCode).toBe(409);
  await deliver(db, 'wms.shipped', { runId: (await orderState(db, orderId)).run.id, shipment: 1, wmsOrderId: 'wms-1', trackingNumber: 'BX0000000001' });
  await pump(db);
  expect((await orderState(db, orderId)).order.status).toBe('return_expected');
  expect(await cancelledEvents()).toHaveLength(0);
});

test('when the cancel is too late for the first parcel, the backordered units are not sent', async () => {
  const { orderId, runId } = await apiOrder();
  await pump(db, { ...happy, 'wms.submit': partialPack, 'wms.label': (p) => [happy['wms.label'](p)[0]!] });
  expect((await cancel(orderId)).statusCode).toBe(202);
  await pump(db, { ...happy, 'wms.cancel': (p) => [['wms.cancel_failed', { runId: p.runId, shipment: p.shipment, wmsOrderId: 'wms-1', error: 'already_shipped' }]] });
  await deliver(db, 'wms.shipped', { runId, shipment: 1, wmsOrderId: 'wms-1', trackingNumber: 'BX0000000001' });
  expect(types(await pump(db))).toEqual(['channel.fulfill']);
  expect((await orderState(db, orderId)).order.status).toBe('return_expected');
  expect(await stock(db, kape, 'KAPE-0001')).toEqual({ on_hand: 119, reserved: 0 });
});

test('cancelling again: the same key replays, a new key changes nothing', async () => {
  const { orderId } = await apiOrder();
  await pump(db, untilAccepted);
  const first = await cancel(orderId);
  const replay = await cancel(orderId);
  expect(replay.statusCode).toBe(202);
  expect(replay.headers['idempotent-replayed']).toBe('true');
  expect(replay.json()).toEqual(first.json());
  expect((await cancel(orderId, 'c-2')).statusCode).toBe(202);
  expect(types(await pump(db))).toEqual(['wms.cancel']);
  const last = await cancel(orderId, 'c-3');
  expect(last.statusCode).toBe(200);
  expect(last.json().status).toBe('cancelled');
  expect(await cancelledEvents()).toHaveLength(1);
  const audited = await withScope(db, sys, (tx) => tx.selectFrom('audit_log').select('target_id').where('action', '=', 'order.cancelled_via_api').execute());
  expect(audited).toEqual([{ target_id: orderId }]);
});

test('two cancels at once undo the order once', async () => {
  const { orderId } = await apiOrder();
  await pump(db, untilAccepted);
  const rs = await Promise.all([cancel(orderId, 'c-1'), cancel(orderId, 'c-2')]);
  expect(rs.map((r) => r.statusCode)).toEqual([202, 202]);
  expect(types(await pump(db))).toEqual(['wms.cancel']);
  expect(await cancelledEvents()).toHaveLength(1);
});

test('a cancel and the warehouse shipping at the same moment: one wins, and the answer says which', async () => {
  const { orderId, runId } = await apiOrder();
  await pump(db, { ...happy, 'wms.label': (p) => [happy['wms.label'](p)[0]!] });
  const [r] = await Promise.all([cancel(orderId), deliver(db, 'wms.shipped', { runId, shipment: 1, wmsOrderId: 'wms-1', trackingNumber: 'BX0000000001' })]);
  expect([202, 409]).toContain(r.statusCode);
  // The warehouse shipped it, so that is how it answers a cancel.
  await pump(db, { ...happy, 'wms.cancel': (p) => [['wms.cancel_failed', { runId: p.runId, shipment: p.shipment, wmsOrderId: 'wms-1', error: 'already_shipped' }]] });
  expect((await orderState(db, orderId)).order.status).toBe(r.statusCode === 202 ? 'return_expected' : 'shipped');
  expect(await cancelledEvents()).toHaveLength(0);
});

test("another brand's order, or none → 404; no Idempotency-Key or an unknown field → 400", async () => {
  const { orderId } = await apiOrder();
  const other = await cancel(orderId, 'c-1', { slug: 'lakad' });
  expect(other.statusCode).toBe(404);
  expect(other.json()).toMatchObject({ error: 'not_found' });
  expect((await cancel('00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
  expect((await cancel(orderId, null)).json()).toMatchObject({ error: 'idempotency_key_required' });
  expect((await cancel(orderId, 'c-1', { payload: { why: 'x' } })).statusCode).toBe(400);
  expect((await orderState(db, orderId)).order.status).toBe('received');
});
