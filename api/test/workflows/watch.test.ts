import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { isFailing, watchPartnerFailures, watchShipTimes } from '../../src/alerts/watch.js';
import type { DB, MessageEvent } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { newEnvelope } from '../../src/messaging/envelope.js';
import { logEvent } from '../../src/messaging/events-log.js';
import { partnerOf } from '../../src/messaging/partner.js';
import { appWithDb, sessionCookie } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { canonical, happy, intake, pump } from '../helpers/flow.js';

const sys = { kind: 'system' } as const;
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

const hours = (h: number) => new Date(Date.now() + h * 3_600_000);
const alerts = (kind: string) => withScope(db, sys, (tx) => tx.selectFrom('alerts').selectAll().where('kind', '=', kind).orderBy('id').execute());

describe('ship-by times', () => {
  test('an unshipped order is reported once when its time is nearly up and once when it is late', async () => {
    const { orderId } = await intake(db, ids.tenants['kape-tayo'], canonical({ channelOrderNumber: '#77' }));
    expect(await watchShipTimes(db, hours(17))).toEqual({ late: 0, dueSoon: 0 });
    expect(await watchShipTimes(db, hours(19))).toEqual({ late: 0, dueSoon: 1 });
    expect(await watchShipTimes(db, hours(20))).toEqual({ late: 0, dueSoon: 0 });
    expect(await watchShipTimes(db, hours(25))).toEqual({ late: 1, dueSoon: 0 });
    expect(await watchShipTimes(db, hours(26))).toEqual({ late: 0, dueSoon: 0 });
    const [late] = await alerts('order_late');
    expect(late).toMatchObject({ severity: 'critical', tenant_id: ids.tenants['kape-tayo'], detail: { orderId } });
    expect(late!.message).toContain('#77 (received)');
  });

  test('shipped and cancelled orders are left alone', async () => {
    await intake(db, ids.tenants['kape-tayo'], canonical());
    await pump(db, happy);
    const b = await intake(db, ids.tenants['kape-tayo'], canonical());
    await withScope(db, sys, (tx) => tx.updateTable('orders').set({ status: 'cancelled' }).where('id', '=', b.orderId).execute());
    expect(await watchShipTimes(db, hours(100))).toEqual({ late: 0, dueSoon: 0 });
  });

  test("a brand's late orders share one alert; another brand gets its own", async () => {
    for (let i = 0; i < 7; i++) await intake(db, ids.tenants['kape-tayo'], canonical());
    await intake(db, ids.tenants.lakad, canonical());
    expect((await watchShipTimes(db, hours(25))).late).toBe(8);
    const rows = await alerts('order_late');
    expect(rows).toHaveLength(2);
    const kape = rows.find((r) => r.tenant_id === ids.tenants['kape-tayo'])!;
    expect(kape.message).toMatch(/^7 .* orders have passed the ship-by time: .* and 2 more$/);
    expect((kape.detail as { orderIds: string[] }).orderIds).toHaveLength(7);
  });

  test("an engineer can change a brand's limit, for new orders only; clients never see it", async () => {
    const t = ids.tenants['kape-tayo'];
    await intake(db, t, canonical());
    const put = async (who: string, hoursTo: number) =>
      app.inject({ method: 'PUT', url: `/api/tenants/${t}/ship-within`, payload: { hours: hoursTo }, cookies: await sessionCookie(app, who) });
    expect((await put('support@pantalan.test', 2)).statusCode).toBe(403);
    expect((await put('engineer@pantalan.test', 0)).statusCode).toBe(400);
    expect((await put('engineer@pantalan.test', 2)).statusCode).toBe(200);
    await intake(db, t, canonical());
    expect((await watchShipTimes(db, hours(3))).late).toBe(1);
    const staff = (await app.inject({ url: '/api/orders', cookies: await sessionCookie(app, 'support@pantalan.test') })).json().items;
    expect(staff.map((o: { shipAlert: string | null }) => o.shipAlert).sort()).toEqual(['late', null]);
    const client = await sessionCookie(app, 'client@kapetayo.test');
    expect((await app.inject({ url: '/api/orders', cookies: client })).body).not.toContain('shipBy');
    expect((await app.inject({ url: '/api/tenants', cookies: client })).body).not.toContain('shipWithinHours');
  });
});

describe('failing partners', () => {
  /** Rows in the message log, dated back: the log itself can only be added to. */
  const log = (type: string, payload: object, tenantId: string, event: MessageEvent, n: number, minutesAgo = 5) =>
    withScope(db, sys, async (tx) => {
      for (let i = 0; i < n; i++) {
        const env = newEnvelope(type, payload, { tenantId });
        await tx
          .insertInto('message_events')
          .values({ at: new Date(Date.now() - minutesAgo * 60_000), correlation_id: env.correlationId, message_id: env.messageId, tenant_id: tenantId, type, event, attempt: 1, partner: partnerOf(env) })
          .execute();
      }
    });

  test('which partner a message talks to', () => {
    expect(partnerOf({ type: 'wms.submit', payload: {} })).toBe('wms');
    expect(partnerOf({ type: 'channel.fulfill', payload: { channel: 'palengke' } })).toBe('palengke');
    expect(partnerOf({ type: 'channel.inventory', payload: { system: 'shopify' } })).toBe('shopify');
    expect(partnerOf({ type: 'channel.fulfill', payload: { channel: 'api' } })).toBeNull();
    expect(partnerOf({ type: 'wms.accepted', payload: {} })).toBeNull(); // Daloy's own answer, not a call
    expect(partnerOf({ type: 'channel.fulfill', payload: null })).toBeNull();
  });

  test('the log records the partner by itself', async () => {
    await withScope(db, sys, (tx) => logEvent(tx, { env: newEnvelope('wms.submit', {}), event: 'consumed' }));
    const row = await withScope(db, sys, (tx) => tx.selectFrom('message_events').select('partner').executeTakeFirstOrThrow());
    expect(row.partner).toBe('wms');
  });

  test('when a rate counts as failing', () => {
    const s = { attempts: 10, failures: 3, failing_messages: 3, before_attempts: 100, before_failures: 2 };
    expect(isFailing(s)).toBe(true);
    expect(isFailing({ ...s, before_failures: 20 })).toBe(false); // its usual rate
    expect(isFailing({ ...s, failures: 6, before_failures: 60 })).toBe(true); // half failing is always news
    expect(isFailing({ ...s, failures: 5, failing_messages: 1 })).toBe(false); // one bad message retrying
    expect(isFailing({ ...s, attempts: 4 })).toBe(false);
  });

  test('the shared warehouse is judged across brands; one alert, not repeated', async () => {
    await log('wms.submit', {}, ids.tenants['kape-tayo'], 'retried', 2);
    await log('wms.submit', {}, ids.tenants.lakad, 'parked', 2);
    await log('wms.submit', {}, ids.tenants.lakad, 'consumed', 2);
    expect(await watchPartnerFailures(db)).toBe(1);
    expect(await watchPartnerFailures(db)).toBe(0);
    const [a] = await alerts('partner_failing');
    expect(a).toMatchObject({ severity: 'critical', tenant_id: null, detail: { partner: 'wms', attempts: 6, failures: 4 } });
    expect(a!.message).toContain('4 of 6 calls failed');
  });

  test("a brand's shop is judged alone, and against its own usual rate", async () => {
    const f = { channel: 'shopify' };
    await log('channel.fulfill', f, ids.tenants['kape-tayo'], 'consumed', 20, 300);
    await log('channel.fulfill', f, ids.tenants['kape-tayo'], 'consumed', 7);
    await log('channel.fulfill', f, ids.tenants['kape-tayo'], 'retried', 3);
    await log('channel.fulfill', f, ids.tenants.lakad, 'consumed', 10);
    expect(await watchPartnerFailures(db)).toBe(1);
    expect((await alerts('partner_failing'))[0]).toMatchObject({ severity: 'warning', tenant_id: ids.tenants['kape-tayo'] });
  });
});

describe('bulk replay by partner', () => {
  const park = (type: string, payload: object, tenantId: string, raw = false) =>
    withScope(db, sys, async (tx) => {
      const { insertDeadLetter, insertRawDeadLetter } = await import('../../src/messaging/parking.js');
      if (raw) await insertRawDeadLetter(tx, 'q.x', Buffer.from('junk'), 'unparseable');
      else await insertDeadLetter(tx, `q.${type}`, { ...newEnvelope(type, payload, { tenantId }), failures: [{ at: '', attempt: 5, error: 'HTTP 503', permanent: false }] });
      return (await tx.selectFrom('dead_letters').select('id').orderBy('id', 'desc').executeTakeFirstOrThrow()).id;
    });
  const replay = async (payload: object, who = 'support@pantalan.test') =>
    app.inject({ method: 'POST', url: '/api/dead-letters/replay-group', payload, cookies: await sessionCookie(app, who) });
  const statuses = async () => (await withScope(db, sys, (tx) => tx.selectFrom('dead_letters').select(['id', 'status']).orderBy('id').execute())).map((r) => r.status);

  test('groups open dead letters by connection', async () => {
    const { 'kape-tayo': kape, lakad } = ids.tenants;
    await park('wms.submit', {}, kape);
    const last = await park('wms.submit', {}, lakad);
    await park('channel.fulfill', { channel: 'shopify' }, kape);
    await park('', {}, kape, true);
    const r = await app.inject({ url: '/api/dead-letters/groups', cookies: await sessionCookie(app, 'support@pantalan.test') });
    expect(r.json().items).toEqual([
      expect.objectContaining({ partner: 'wms', tenantId: null, open: 2, replayable: 2, newestId: last, lastError: 'HTTP 503', answering: null }),
      expect.objectContaining({ partner: 'shopify', tenantId: kape, open: 1 }),
      expect.objectContaining({ partner: null, open: 1, replayable: 0 }),
    ]);
    expect((await app.inject({ url: '/api/dead-letters/groups', cookies: await sessionCookie(app, 'client@kapetayo.test') })).statusCode).toBe(403);
  });

  test("replays only that partner's, only up to what was seen, oldest first", async () => {
    const { 'kape-tayo': kape, lakad } = ids.tenants;
    await park('channel.fulfill', { channel: 'shopify', n: 1 }, kape);
    await park('channel.fulfill', { channel: 'shopify' }, lakad);
    const seen = await park('channel.fulfill', { channel: 'shopify', n: 2 }, kape);
    await park('wms.submit', {}, kape);
    await park('channel.fulfill', { channel: 'shopify', n: 3 }, kape); // parked after the page loaded
    const r = await replay({ partner: 'shopify', tenantId: kape, upToId: seen });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toEqual({ replayed: 2, remaining: 0 });
    expect(await statuses()).toEqual(['replayed', 'open', 'replayed', 'open', 'open']);
    const sent = await withScope(db, sys, (tx) => tx.selectFrom('outbox').select('envelope').orderBy('id').execute());
    expect(sent.map((s) => (s.envelope as { payload: { n: number } }).payload.n)).toEqual([1, 2]);
    expect((await replay({ partner: 'shopify', tenantId: kape, upToId: seen })).json()).toEqual({ replayed: 0, remaining: 0 });
  });

  test('a shop needs its brand named, a shared partner must not have one, clients may not', async () => {
    const kape = ids.tenants['kape-tayo'];
    expect((await replay({ partner: 'shopify', tenantId: null, upToId: 9 })).json()).toEqual({ error: 'tenant_required' });
    expect((await replay({ partner: 'wms', tenantId: kape, upToId: 9 })).json()).toEqual({ error: 'tenant_not_allowed' });
    expect((await replay({ partner: 'wms', tenantId: null, upToId: 9 }, 'client@kapetayo.test')).statusCode).toBe(403);
  });

  test('two people pressing it together send each message once, 100 at a time', async () => {
    const last = await withScope(db, sys, async (tx) => {
      const { insertDeadLetter } = await import('../../src/messaging/parking.js');
      for (let i = 0; i < 130; i++) await insertDeadLetter(tx, 'q', newEnvelope('wms.submit', {}, { tenantId: ids.tenants.lakad }));
      return (await tx.selectFrom('dead_letters').select('id').orderBy('id', 'desc').executeTakeFirstOrThrow()).id;
    });
    const body = { partner: 'wms', tenantId: null, upToId: last };
    const rs = await Promise.all([replay(body), replay(body)]);
    expect(rs.reduce((n, r) => n + r.json().replayed, 0)).toBeGreaterThanOrEqual(100);
    await replay(body);
    const out = await withScope(db, sys, (tx) => tx.selectFrom('outbox').select('id').execute());
    expect(out).toHaveLength(130);
  });
});
