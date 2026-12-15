import type { ServerResponse } from 'node:http';
import type { Kysely } from 'kysely';
import { sealSecrets } from '../../src/connections/crypto.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { BACKOFF_MS, DISABLE_AFTER, deliverDue, resendDelivery } from '../../src/webhooks/deliver.js';
import { verifySignature } from '../../src/webhooks/signing.js';
import { testConfig } from '../helpers/config.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { receiver, type Received } from '../helpers/sim.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let ids: SeedIds;
const sys = { kind: 'system' } as const;
const key = testConfig().secretsKey;
const SECRET = 'whsec_test_secret';
let rx: Awaited<ReturnType<typeof receiver>>;
let respond: (r: Received, res: ServerResponse) => void;

beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  rx = await receiver((r, res) => respond(r, res));
});
beforeEach(async () => {
  ids = await resetAndSeed(owner, db);
  rx.got.length = 0;
  respond = (_r, res) => res.end('ok');
});
afterAll(async () => {
  await rx.close();
  await db.destroy();
  await owner.destroy();
});

// Real time: resend schedules with the wall clock.
const t0 = new Date();
const at = (ms: number) => new Date(t0.getTime() + ms);
const deps = (now: Date, over: Partial<Parameters<typeof deliverDue>[0]> = {}) => ({ db, secretsKey: key, allowPrivate: true, now: () => now, ...over });

async function subscription(url = `${rx.url}/hook`, tenant: keyof SeedIds['tenants'] = 'kape-tayo') {
  return withScope(db, sys, (tx) =>
    tx
      .insertInto('webhook_subscriptions')
      .values({ tenant_id: ids.tenants[tenant], url, events: ['*'], secret_sealed: sealSecrets(key, { secret: SECRET }), updated_at: t0 })
      .returning('id')
      .executeTakeFirstOrThrow(),
  ).then((r) => r.id);
}

async function delivery(subId: string, tenant: keyof SeedIds['tenants'] = 'kape-tayo') {
  return withScope(db, sys, async (tx) => {
    const ev = await tx
      .insertInto('api_events')
      .values({ id: crypto.randomUUID(), tenant_id: ids.tenants[tenant], type: 'order.shipped', data: JSON.stringify({ orderId: 'o-1' }) })
      .returning('id')
      .executeTakeFirstOrThrow();
    const d = await tx
      .insertInto('webhook_deliveries')
      .values({ tenant_id: ids.tenants[tenant], subscription_id: subId, event_id: ev.id, next_attempt_at: t0 })
      .returning('id')
      .executeTakeFirstOrThrow();
    return d.id;
  });
}

const row = (id: number) => withScope(db, sys, (tx) => tx.selectFrom('webhook_deliveries').selectAll().where('id', '=', id).executeTakeFirstOrThrow());
const sub = (id: string) => withScope(db, sys, (tx) => tx.selectFrom('webhook_subscriptions').selectAll().where('id', '=', id).executeTakeFirstOrThrow());
const attempts = (id: number) => withScope(db, sys, (tx) => tx.selectFrom('webhook_attempts').selectAll().where('delivery_id', '=', id).orderBy('id').execute());

test('a due delivery is sent once, signed, and recorded as delivered', async () => {
  const id = await delivery(await subscription());
  expect(await deliverDue(deps(t0))).toEqual({ delivered: 1, retried: 0, failed: 0 });
  expect(rx.got).toHaveLength(1);
  const got = rx.got[0]!;
  expect(verifySignature(SECRET, got.body, String(got.headers['daloy-signature']), t0)).toBe(true);
  expect(JSON.parse(got.body)).toMatchObject({ type: 'order.shipped', apiVersion: 'v1', data: { orderId: 'o-1' } });
  expect(got.headers['daloy-delivery-attempt']).toBe('1');
  expect(await row(id)).toMatchObject({ status: 'delivered', attempts: 1, last_status_code: 200 });
  expect((await attempts(id)).map((a) => a.status_code)).toEqual([200]);
  expect(await deliverDue(deps(at(1000)))).toEqual({ delivered: 0, retried: 0, failed: 0 });
});

test('a 500 backs off 30 s: nothing before, a retry after', async () => {
  respond = (_r, res) => res.writeHead(500).end('down');
  const id = await delivery(await subscription());
  await deliverDue(deps(t0));
  const r = await row(id);
  expect(r).toMatchObject({ status: 'pending', attempts: 1, last_status_code: 500 });
  expect(r.next_attempt_at.getTime()).toBe(at(BACKOFF_MS[0]!).getTime());
  expect(r.lease_until).toBeNull();
  await deliverDue(deps(at(29_000)));
  expect(rx.got).toHaveLength(1);
  await deliverDue(deps(at(31_000)));
  expect(rx.got).toHaveLength(2);
  expect(rx.got[1]!.headers['daloy-delivery-attempt']).toBe('2');
});

test('the 6th failure gives up and counts against the subscription', async () => {
  respond = (_r, res) => res.writeHead(503).end();
  const subId = await subscription();
  const id = await delivery(subId);
  let now = t0;
  for (let i = 0; i < 6; i++) {
    await deliverDue(deps(now));
    now = new Date((await row(id)).next_attempt_at.getTime() + 1);
  }
  expect(rx.got).toHaveLength(6);
  expect(await row(id)).toMatchObject({ status: 'failed', attempts: 6 });
  expect((await sub(subId)).consecutive_failures).toBe(1);
});

test(`${DISABLE_AFTER} given-up deliveries in a row disable the subscription and raise an alert`, async () => {
  respond = (_r, res) => res.writeHead(500).end();
  const subId = await subscription();
  await withScope(db, sys, (tx) => tx.updateTable('webhook_subscriptions').set({ consecutive_failures: DISABLE_AFTER - 1 }).where('id', '=', subId).execute());
  const id = await delivery(subId);
  await withScope(db, sys, (tx) => tx.updateTable('webhook_deliveries').set({ attempts: 5 }).where('id', '=', id).execute());
  await deliverDue(deps(t0));
  const s = await sub(subId);
  expect(s).toMatchObject({ enabled: false, consecutive_failures: DISABLE_AFTER });
  expect(s.disabled_reason).toContain('in a row');
  const alerts = await withScope(db, sys, (tx) => tx.selectFrom('alerts').select('kind').where('kind', '=', 'webhook_disabled').execute());
  expect(alerts).toHaveLength(1);
});

test('410 Gone fails at once and disables the subscription', async () => {
  respond = (_r, res) => res.writeHead(410).end();
  const subId = await subscription();
  const id = await delivery(subId);
  await deliverDue(deps(t0));
  expect(await row(id)).toMatchObject({ status: 'failed', attempts: 1, last_status_code: 410 });
  expect(await sub(subId)).toMatchObject({ enabled: false, disabled_reason: 'endpoint returned 410 Gone' });
});

test('a hanging endpoint times out without holding up another subscription', async () => {
  respond = (r, res) => (r.path === '/slow' ? undefined : res.end('ok'));
  const slow = await delivery(await subscription(`${rx.url}/slow`));
  const fast = await delivery(await subscription(`${rx.url}/fast`));
  await deliverDue(deps(t0, { timeoutMs: 300 }));
  expect(await row(fast)).toMatchObject({ status: 'delivered' });
  expect(await row(slow)).toMatchObject({ status: 'pending', attempts: 1 });
  expect((await attempts(slow))[0]!.error).toContain('timeout');
});

test('a redirect counts as a failure and is not followed', async () => {
  respond = (r, res) => (r.path === '/moved' ? res.writeHead(302, { location: `${rx.url}/elsewhere` }).end() : res.end('ok'));
  const id = await delivery(await subscription(`${rx.url}/moved`));
  await deliverDue(deps(t0));
  expect(rx.got.map((g) => g.path)).toEqual(['/moved']);
  expect(await row(id)).toMatchObject({ status: 'pending', last_status_code: 302, last_error: 'redirects are not followed' });
});

test('two runners at once send each due delivery exactly once', async () => {
  const subId = await subscription();
  for (let i = 0; i < 6; i++) await delivery(subId);
  const [a, b] = await Promise.all([deliverDue(deps(t0)), deliverDue(deps(t0))]);
  expect(a.delivered + b.delivered).toBe(6);
  expect(rx.got).toHaveLength(6);
});

test('a URL that now resolves to a private address is refused before any request', async () => {
  const id = await delivery(await subscription('https://hooks.kapetayo.example/x'));
  const fetchSpy = vi.fn();
  await deliverDue(deps(t0, { allowPrivate: false, resolve: async () => ['10.0.0.5'], fetch: fetchSpy as unknown as typeof fetch }));
  expect(fetchSpy).not.toHaveBeenCalled();
  expect((await attempts(id))[0]!.error).toMatch(/^url_not_allowed/);
});

test('resend queues a delivered row again; refused while the subscription is disabled', async () => {
  const subId = await subscription();
  const id = await delivery(subId);
  await deliverDue(deps(t0));
  expect(await withScope(db, sys, (tx) => resendDelivery(tx, id))).toBe('queued');
  expect(await row(id)).toMatchObject({ status: 'pending' });
  await deliverDue(deps(at(60_000)));
  expect(await row(id)).toMatchObject({ status: 'delivered', attempts: 2 });

  await withScope(db, sys, (tx) => tx.updateTable('webhook_subscriptions').set({ enabled: false }).where('id', '=', subId).execute());
  expect(await withScope(db, sys, (tx) => resendDelivery(tx, id))).toBe('subscription_disabled');
});
