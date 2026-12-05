import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { scanDeadlines } from '../../src/workflows/scheduler.js';
import { appWithDb, sessionCookie } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { canonical, deliver, happy, intake, names, orderState, pump, types } from '../helpers/flow.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let app: FastifyInstance;
let ids: SeedIds;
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

const later = (min: number) => new Date(Date.now() + min * 60_000);
const silentSubmit = { ...happy, 'wms.submit': () => [] };

test('a timeout re-sends the command; after 3 attempts the order needs attention', async () => {
  const { orderId } = await intake(db, ids.tenants['kape-tayo'], canonical());
  const sent = types(await pump(db, silentSubmit));
  for (const m of [6, 12, 18]) {
    expect(await scanDeadlines(db, names, later(m))).toBe(1);
    sent.push(...types(await pump(db, silentSubmit, { now: later(m) })));
  }
  expect(sent).toEqual(['wms.submit', 'wms.submit', 'wms.submit']);
  const s = await orderState(db, orderId);
  expect(s.order).toMatchObject({ status: 'needs_attention', hold_reason: 'submit_timed_out' });
  expect(s.run.state).toBe('failed');
});

test('each deadline is claimed once', async () => {
  await intake(db, ids.tenants['kape-tayo'], canonical());
  await pump(db, silentSubmit);
  const [a, b] = await Promise.all([scanDeadlines(db, names, later(6)), scanDeadlines(db, names, later(6))]);
  expect(a + b).toBe(1);
  expect(await scanDeadlines(db, names, later(7))).toBe(0);
});

test('a failed order can be resumed and finishes', async () => {
  const { orderId } = await intake(db, ids.tenants['kape-tayo'], canonical());
  await pump(db, silentSubmit);
  for (const m of [6, 12, 18]) {
    await scanDeadlines(db, names, later(m));
    await pump(db, silentSubmit, { now: later(m) });
  }
  const cookies = await sessionCookie(app, 'support@pantalan.test');
  expect((await app.inject({ method: 'POST', url: `/api/orders/${orderId}/resume`, cookies })).statusCode).toBe(202);
  await pump(db);
  expect((await orderState(db, orderId)).order.status).toBe('shipped');
});

describe('order API', () => {
  test('list and detail, with steps and timeline', async () => {
    const { orderId } = await intake(db, ids.tenants['kape-tayo'], canonical());
    await pump(db);
    const cookies = await sessionCookie(app, 'support@pantalan.test');
    const list = (await app.inject({ url: '/api/orders?status=shipped', cookies })).json();
    expect(list.items).toHaveLength(1);
    const d = (await app.inject({ url: `/api/orders/${orderId}`, cookies })).json();
    expect(d).toMatchObject({ status: 'shipped', run: { state: 'completed' } });
    expect(d.steps.map((s: { step: string }) => s.step)).toEqual(['validate', 'reserve', 'submit', 'pack', 'label', 'attach', 'ship', 'fulfill']);
    expect(d.timeline.map((t: { kind: string }) => t.kind)).toContain('shipped');
  });

  test("a client cannot read another tenant's order (404) and cannot cancel", async () => {
    const { orderId } = await intake(db, ids.tenants.lakad, canonical({ lines: [{ channelSku: 'LK-TOTE', qty: 1, unitPriceMinor: 1 }] }));
    const kape = await sessionCookie(app, 'client@kapetayo.test');
    expect((await app.inject({ url: `/api/orders/${orderId}`, cookies: kape })).statusCode).toBe(404);
    const lakad = await sessionCookie(app, 'client@lakad.test');
    expect((await app.inject({ url: `/api/orders/${orderId}`, cookies: lakad })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/orders/${orderId}/cancel`, payload: {}, cookies: lakad })).statusCode).toBe(403);
  });

  test('cancel enqueues the request and is audited; resume is 409 unless held', async () => {
    const { orderId } = await intake(db, ids.tenants['kape-tayo'], canonical());
    const cookies = await sessionCookie(app, 'support@pantalan.test');
    expect((await app.inject({ method: 'POST', url: `/api/orders/${orderId}/resume`, cookies })).statusCode).toBe(409);
    const r = await app.inject({ method: 'POST', url: `/api/orders/${orderId}/cancel`, payload: { reason: 'duplicate' }, cookies });
    expect(r.statusCode).toBe(202);
    await pump(db);
    expect((await orderState(db, orderId)).order.status).toBe('cancelled');
    const audited = await withScope(db, { kind: 'system' }, (tx) => tx.selectFrom('audit_log').select('action').where('action', '=', 'order.cancel_requested').execute());
    expect(audited).toHaveLength(1);
  });
});

test('resuming a run whose cancellation timed out finishes the cancellation, not the order', async () => {
  const { orderId, runId } = await intake(db, ids.tenants['kape-tayo'], canonical());
  const stopAtPack = { ...happy, 'wms.submit': (p: Record<string, unknown>) => [happy['wms.submit'](p)[0]!], 'wms.cancel': () => [] };
  await pump(db, stopAtPack);
  await deliver(db, 'order.cancel_requested', { orderId, source: 'channel' });
  await pump(db, stopAtPack);
  for (const m of [6, 12, 18]) {
    await scanDeadlines(db, names, later(m));
    await pump(db, stopAtPack, { now: later(m) });
  }
  expect((await orderState(db, orderId)).run.state).toBe('failed');
  await deliver(db, 'workflow.resume', { runId });
  const cmds = types(await pump(db));
  expect(cmds).toEqual(['wms.cancel']);
  expect((await orderState(db, orderId)).order.status).toBe('cancelled');
});
