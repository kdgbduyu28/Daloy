import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { setChaos } from '../../src/sim/chaos.js';
import { dispatchDue, enqueueWebhook } from '../../src/sim/webhooks.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';
import { receiver } from '../helpers/sim.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let rx: Awaited<ReturnType<typeof receiver>>;
let status = 200;
beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  rx = await receiver((r, res) => {
    if (r.path === '/hang') return; // never answers
    res.statusCode = r.path === '/fail' ? 500 : status;
    res.end();
  });
});
beforeEach(async () => {
  status = 200;
  rx.got.length = 0;
  await resetAndSeed(owner, db);
});
afterAll(async () => {
  await rx.close();
  await db.destroy();
  await owner.destroy();
});

const hook = (path: string, extra: { id?: string } = {}) => ({
  accountId: null,
  system: 'wms' as const,
  topic: 'order.packed',
  url: `${rx.url}${path}`,
  body: JSON.stringify({ hello: path }),
  headers: { 'content-type': 'application/json', 'x-sim-signature': 'sig', 'x-webhook-id': extra.id ?? 'w1' },
});
const rows = () => db.selectFrom('sim.webhook_deliveries').selectAll().orderBy('id').execute();

test('delivers a due webhook with its headers and body', async () => {
  const now = new Date();
  await enqueueWebhook(db, hook('/ok'), now);
  expect(await dispatchDue(db, now)).toEqual({ delivered: 1, failed: 0, retried: 0 });
  expect(rx.got[0]).toMatchObject({ path: '/ok', body: '{"hello":"/ok"}' });
  expect(rx.got[0]!.headers['x-sim-signature']).toBe('sig');
  expect((await rows())[0]).toMatchObject({ status: 'delivered', attempts: 1, last_status: 200 });
});

test('rows not yet due are not sent', async () => {
  const now = new Date();
  await enqueueWebhook(db, hook('/ok'), new Date(now.getTime() + 5000));
  expect(await dispatchDue(db, now)).toEqual({ delivered: 0, failed: 0, retried: 0 });
  expect(rx.got).toHaveLength(0);
});

test('a 500 is retried after 10 s, then delivered', async () => {
  const now = new Date();
  status = 500;
  await enqueueWebhook(db, hook('/ok'), now);
  expect(await dispatchDue(db, now)).toMatchObject({ retried: 1 });
  expect(await dispatchDue(db, new Date(now.getTime() + 9_000))).toMatchObject({ delivered: 0, retried: 0 });
  status = 200;
  expect(await dispatchDue(db, new Date(now.getTime() + 10_000))).toMatchObject({ delivered: 1 });
  expect((await rows())[0]).toMatchObject({ status: 'delivered', attempts: 2 });
});

test('5 failures → failed, with the last status recorded', async () => {
  let now = new Date();
  await enqueueWebhook(db, hook('/fail'), now);
  for (let i = 0; i < 5; i++) {
    await dispatchDue(db, now);
    now = new Date(now.getTime() + 3_600_000);
  }
  expect((await rows())[0]).toMatchObject({ status: 'failed', attempts: 5, last_status: 500, last_error: 'HTTP 500' });
  expect(rx.got).toHaveLength(5);
});

test('a target that never answers times out without delaying the other deliveries', async () => {
  const now = new Date();
  await enqueueWebhook(db, hook('/hang'), now);
  await enqueueWebhook(db, hook('/ok'), now);
  const start = Date.now();
  const done = dispatchDue(db, now, { timeoutMs: 1500 });
  while (!rx.got.some((r) => r.path === '/ok')) await new Promise((r) => setTimeout(r, 20));
  expect(Date.now() - start).toBeLessThan(1000);
  expect(await done).toEqual({ delivered: 1, failed: 0, retried: 1 });
  const hung = (await rows()).find((r) => r.url.endsWith('/hang'))!;
  expect(hung.last_error).toMatch(/timed out/);
});

test('duplicateWebhookRate 1 → the receiver gets the same webhook twice', async () => {
  const now = new Date();
  await setChaos(db, 'wms', null, { duplicateWebhookRate: 1 }, 60);
  await enqueueWebhook(db, hook('/ok', { id: 'dup-1' }), now);
  await dispatchDue(db, now, { random: () => 0 });
  expect(rx.got.map((r) => r.headers['x-webhook-id'])).toEqual(['dup-1', 'dup-1']);
});

test('a webhook is claimed by one dispatcher only', async () => {
  const now = new Date();
  await enqueueWebhook(db, hook('/ok'), now);
  const [a, b] = await Promise.all([dispatchDue(db, now), dispatchDue(db, now)]);
  expect(a.delivered + b.delivered).toBe(1);
  expect(rx.got).toHaveLength(1);
});

test('a retried webhook is signed at send time, so its timestamp is fresh', async () => {
  const { simSignatureHeaders, hmacHex } = await import('../../src/sim/signing.js');
  const wms = await db.selectFrom('sim.accounts').selectAll().where('system', '=', 'wms').executeTakeFirstOrThrow();
  const t0 = new Date('2026-12-05T00:00:00Z');
  const body = '{"event":"order.packed"}';
  await enqueueWebhook(db, { ...hook('/ok'), accountId: wms.id, body, headers: { 'content-type': 'application/json', ...simSignatureHeaders(wms.credentials.webhookSecret!, body, t0) } }, t0);
  const later = new Date(t0.getTime() + 30 * 60_000);
  await dispatchDue(db, later);
  const h = rx.got[0]!.headers;
  expect(h['x-sim-timestamp']).toBe(String(later.getTime() / 1000));
  expect(h['x-sim-signature']).toBe(hmacHex(wms.credentials.webhookSecret!, `${h['x-sim-timestamp']}.${body}`));
});
