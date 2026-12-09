import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { newEnvelope } from '../../src/messaging/envelope.js';
import { fanOut } from '../../src/webhooks/fanout.js';
import { FANOUT_QUEUE, ORCHESTRATOR_BINDINGS, commandQueue, workQueues } from '../../src/workflows/orchestrator.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { canonical, deliver, happy, intake, partialPack, pump } from '../helpers/flow.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let ids: SeedIds;
const sys = { kind: 'system' } as const;

beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
beforeEach(async () => {
  ids = await resetAndSeed(owner, db);
});
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

const events = (type?: string) =>
  withScope(db, sys, (tx) => {
    let q = tx.selectFrom('api_events').select(['id', 'type', 'tenant_id', 'subject_id', 'data']).orderBy('created_at');
    if (type) q = q.where('type', '=', type);
    return q.execute();
  });

test('intake writes order.received and its outbox message in the same transaction', async () => {
  const t = ids.tenants['kape-tayo'];
  const { orderId } = await intake(db, t, canonical({ channelOrderNumber: '#9001' }));
  const ev = await events('order.received');
  expect(ev).toHaveLength(1);
  expect(ev[0]).toMatchObject({ tenant_id: t, subject_id: orderId, data: { orderId, reference: '#9001', channel: 'shopify', status: 'received' } });
  const outbox = await withScope(db, sys, (tx) => tx.selectFrom('outbox').select(['routing_key', 'envelope']).execute());
  const msg = outbox.find((o) => o.routing_key === `order.received.${t}`);
  expect((msg!.envelope as { messageId: string }).messageId).toBe(ev[0]!.id);
});

test('the happy flow writes one order.shipped', async () => {
  await intake(db, ids.tenants['kape-tayo'], canonical());
  await pump(db);
  const shipped = await events('order.shipped');
  expect(shipped).toHaveLength(1);
  expect(shipped[0]!.data).toMatchObject({ shipment: 1, trackingNumber: 'BX0000000001', carrier: 'bilis', partial: false });
});

test('a partial pack writes one order.shipped per shipment, the first marked partial', async () => {
  await intake(db, ids.tenants['kape-tayo'], canonical({ lines: [{ channelSku: 'KT-ARABICA-250', qty: 4, unitPriceMinor: 45000 }] }));
  await pump(db, { ...happy, 'wms.submit': partialPack });
  const shipped = (await events('order.shipped')).map((e) => e.data as { shipment: number; partial: boolean });
  expect(shipped).toEqual([expect.objectContaining({ shipment: 1, partial: true }), expect.objectContaining({ shipment: 2, partial: false })]);
});

test('cancelling before the warehouse accepts writes order.cancelled once', async () => {
  const { orderId } = await intake(db, ids.tenants['kape-tayo'], canonical());
  await deliver(db, 'order.cancel_requested', { orderId, source: 'staff' }, { tenantId: ids.tenants['kape-tayo'] });
  await pump(db);
  await deliver(db, 'order.cancel_requested', { orderId, source: 'staff' }, { tenantId: ids.tenants['kape-tayo'] });
  await pump(db);
  expect(await events('order.cancelled')).toHaveLength(1);
});

test('fanOut: one delivery per matching enabled subscription of the tenant; again inserts nothing', async () => {
  const t = ids.tenants['kape-tayo'];
  const sub = (tenantId: string, evs: string[], enabled = true) =>
    withScope(db, sys, (tx) =>
      tx
        .insertInto('webhook_subscriptions')
        .values({ tenant_id: tenantId, url: 'https://x.example.com', events: evs, secret_sealed: 's', enabled, updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
  const a = await sub(t, ['order.shipped']);
  const b = await sub(t, ['*']);
  await sub(t, ['order.shipped'], false);
  await sub(t, ['order.received']);
  await sub(ids.tenants['banig-home'], ['*']);

  const env = newEnvelope('order.shipped', { orderId: 'x' }, { tenantId: t });
  await withScope(db, sys, (tx) => tx.insertInto('api_events').values({ id: env.messageId, tenant_id: t, type: env.type, data: '{}' }).execute());
  expect(await withScope(db, sys, (tx) => fanOut(tx, env))).toBe(2);
  expect(await withScope(db, sys, (tx) => fanOut(tx, env))).toBe(0);
  const rows = await withScope(db, sys, (tx) => tx.selectFrom('webhook_deliveries').select(['subscription_id', 'status']).execute());
  expect(rows.map((r) => r.subscription_id).sort()).toEqual([a.id, b.id].sort());
  expect(rows.every((r) => r.status === 'pending')).toBe(true);
});

test('the orchestrator no longer binds every order.* event; the fan-out queue binds each public event', () => {
  expect(ORCHESTRATOR_BINDINGS).not.toContain('order.#');
  expect(ORCHESTRATOR_BINDINGS).toContain('order.cancel_requested.#');
  const fanout = workQueues('p').find((q) => q.name === commandQueue('p', FANOUT_QUEUE))!;
  expect(fanout.bindings.map((b) => b.routingKey).sort()).toEqual(
    ['inventory.changed.#', 'order.cancelled.#', 'order.received.#', 'order.shipped.#', 'tracking.updated.#'],
  );
  expect(fanout.bindings.every((b) => b.exchange === 'events')).toBe(true);
});
