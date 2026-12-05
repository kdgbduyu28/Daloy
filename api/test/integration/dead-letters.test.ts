import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { startConsumer } from '../../src/messaging/consumer.js';
import { newEnvelope, type Envelope } from '../../src/messaging/envelope.js';
import { PermanentError } from '../../src/messaging/errors.js';
import { startParkingConsumer } from '../../src/messaging/parking.js';
import { relayOnce } from '../../src/messaging/relay.js';
import { appWithDb, sessionCookie } from '../helpers/app.js';
import { testBroker, type TestBroker } from '../helpers/broker.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';

const sys = { kind: 'system' } as const;
let db: Kysely<DB>;
let owner: Kysely<DB>;
let app: FastifyInstance;
let tb: TestBroker;
let stops: (() => Promise<void>)[];
let handled: Envelope[];

beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  app = await appWithDb(db);
});
beforeEach(async () => {
  await resetAndSeed(owner, db);
  tb = await testBroker();
  handled = [];
  stops = [
    await startParkingConsumer({ db, broker: tb.broker, names: tb.names }),
    // Fails permanently on first delivery unless the payload says otherwise; replays succeed.
    await startConsumer({ db, broker: tb.broker, names: tb.names, maxAttempts: 5 }, tb.workQueue, 'dl-test', async (_tx, env) => {
      const p = env.payload as { mode?: 'always-fail' | 'permanent' };
      if (p.mode === 'always-fail') throw new Error('boom');
      if (p.mode === 'permanent' && !env.replayOf) throw new PermanentError('unknown SKU KT-999');
      handled.push(env);
    }),
  ];
});
afterEach(async () => {
  for (const s of stops) await s();
  await tb.cleanup();
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

const until = async (fn: () => boolean | Promise<boolean>, ms = 8000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
};
const openDeadLetters = () =>
  withScope(db, sys, (tx) => tx.selectFrom('dead_letters').selectAll().where('status', '=', 'open').execute());

async function park(payload: object): Promise<{ id: number; env: Envelope }> {
  const env = newEnvelope('test.work', payload, { correlationId: `corr-${Math.random()}` });
  await tb.broker.publish({ exchange: tb.names.commands, routingKey: 'test.work' }, env);
  await until(async () => (await openDeadLetters()).some((d) => d.message_id === env.messageId));
  const row = (await openDeadLetters()).find((d) => d.message_id === env.messageId)!;
  return { id: row.id, env };
}
const as = (email: string) => sessionCookie(app, email);

test('parked message becomes an open dead letter with its failures', async () => {
  const { env } = await park({ mode: 'always-fail' });
  const r = await app.inject({ url: '/api/dead-letters?status=open', cookies: await as('support@pantalan.test') });
  expect(r.statusCode).toBe(200);
  const item = r.json().items.find((d: { messageId: string }) => d.messageId === env.messageId);
  expect(item).toMatchObject({ attempt: 5, status: 'open', queue: tb.workQueue, error: 'boom' });
  const detail = await app.inject({ url: `/api/dead-letters/${item.id}`, cookies: await as('support@pantalan.test') });
  expect(detail.json().failures).toHaveLength(5);
});

test('replay publishes a new message with the same correlation id', async () => {
  const { id, env } = await park({ mode: 'permanent' });
  const r = await app.inject({ method: 'POST', url: `/api/dead-letters/${id}/replay`, payload: {}, cookies: await as('support@pantalan.test') });
  expect(r.statusCode).toBe(202);
  await relayOnce(db, tb.broker);
  await until(() => handled.length === 1);
  const replayed = handled[0]!;
  expect(replayed.messageId).toBe(r.json().messageId);
  expect(replayed.messageId).not.toBe(env.messageId);
  expect(replayed).toMatchObject({ correlationId: env.correlationId, replayOf: env.messageId, attempt: 1, failures: [] });
});

test('second replay or discard after replay is 409', async () => {
  const { id } = await park({ mode: 'permanent' });
  const cookies = await as('support@pantalan.test');
  const first = await app.inject({ method: 'POST', url: `/api/dead-letters/${id}/replay`, payload: {}, cookies });
  expect(first.statusCode).toBe(202);
  const again = await app.inject({ method: 'POST', url: `/api/dead-letters/${id}/replay`, payload: {}, cookies });
  expect(again.statusCode).toBe(409);
  expect(again.json()).toEqual({ error: 'already_resolved' });
  const discard = await app.inject({ method: 'POST', url: `/api/dead-letters/${id}/discard`, payload: { reason: 'dup' }, cookies });
  expect(discard.statusCode).toBe(409);
  const outbox = await withScope(db, sys, (tx) => tx.selectFrom('outbox').select('id').execute());
  expect(outbox).toHaveLength(1);
});

test('two replays at the same moment publish once', async () => {
  const { id } = await park({ mode: 'permanent' });
  const cookies = await as('support@pantalan.test');
  const rs = await Promise.all([1, 2].map(() =>
    app.inject({ method: 'POST', url: `/api/dead-letters/${id}/replay`, payload: {}, cookies })));
  expect(rs.map((r) => r.statusCode).sort()).toEqual([202, 409]);
});

test('support cannot edit the payload; engineer can', async () => {
  const { id } = await park({ mode: 'permanent', sku: 'KT-999' });
  const edited = { mode: 'permanent', sku: 'KT-001' };
  const bySupport = await app.inject({ method: 'POST', url: `/api/dead-letters/${id}/replay`, payload: { payload: edited }, cookies: await as('support@pantalan.test') });
  expect(bySupport.statusCode).toBe(403);
  expect(bySupport.json()).toEqual({ error: 'edit_requires_engineer' });
  const byEngineer = await app.inject({ method: 'POST', url: `/api/dead-letters/${id}/replay`, payload: { payload: edited }, cookies: await as('engineer@pantalan.test') });
  expect(byEngineer.statusCode).toBe(202);
  await relayOnce(db, tb.broker);
  await until(() => handled.length === 1);
  expect(handled[0]!.payload).toEqual(edited);
  const auditRows = await withScope(db, sys, (tx) =>
    tx.selectFrom('audit_log').select(['action', 'detail']).where('action', '=', 'dead_letter.replay_edited').execute());
  expect(auditRows).toHaveLength(1);
  expect(auditRows[0]!.detail).toMatchObject({ before: { sku: 'KT-999' }, after: { sku: 'KT-001' } });
});

test('discard needs a reason', async () => {
  const { id } = await park({ mode: 'permanent' });
  const cookies = await as('support@pantalan.test');
  const empty = await app.inject({ method: 'POST', url: `/api/dead-letters/${id}/discard`, payload: { reason: '' }, cookies });
  expect(empty.statusCode).toBe(400);
  const ok = await app.inject({ method: 'POST', url: `/api/dead-letters/${id}/discard`, payload: { reason: 'test order, not real' }, cookies });
  expect(ok.statusCode).toBe(204);
  const row = await withScope(db, sys, (tx) => tx.selectFrom('dead_letters').select(['status', 'resolution']).where('id', '=', id).executeTakeFirstOrThrow());
  expect(row).toMatchObject({ status: 'discarded', resolution: { reason: 'test order, not real' } });
});

test('client role gets 403 on every dead-letter route', async () => {
  const cookies = await as('client@kapetayo.test');
  const rs = await Promise.all([
    app.inject({ url: '/api/dead-letters', cookies }),
    app.inject({ url: '/api/dead-letters/1', cookies }),
    app.inject({ method: 'POST', url: '/api/dead-letters/1/replay', payload: {}, cookies }),
    app.inject({ method: 'POST', url: '/api/dead-letters/1/discard', payload: { reason: 'x' }, cookies }),
  ]);
  expect(rs.map((r) => r.statusCode)).toEqual([403, 403, 403, 403]);
});

test('unknown id is 404', async () => {
  const r = await app.inject({ url: '/api/dead-letters/999999', cookies: await as('admin@pantalan.test') });
  expect(r.statusCode).toBe(404);
});

test('unparseable dead letter can be discarded but not replayed', async () => {
  await tb.broker.publishRaw({ exchange: tb.names.commands, routingKey: 'test.work' }, Buffer.from('not json'));
  await until(async () => (await openDeadLetters()).some((d) => d.raw_body === 'not json'));
  const row = (await openDeadLetters()).find((d) => d.raw_body === 'not json')!;
  expect(row.error).toBe('unparseable');
  const cookies = await as('engineer@pantalan.test');
  const replay = await app.inject({ method: 'POST', url: `/api/dead-letters/${row.id}/replay`, payload: {}, cookies });
  expect(replay.statusCode).toBe(409);
  expect(replay.json()).toEqual({ error: 'unparseable' });
  const discard = await app.inject({ method: 'POST', url: `/api/dead-letters/${row.id}/discard`, payload: { reason: 'garbage' }, cookies });
  expect(discard.statusCode).toBe(204);
});

test('the same parked message delivered twice makes one dead letter', async () => {
  const { env } = await park({ mode: 'permanent' });
  await tb.broker.publish({ exchange: tb.names.parkingX, routingKey: '' }, env, { 'x-daloy-queue': tb.workQueue });
  await new Promise((r) => setTimeout(r, 500));
  const rows = await withScope(db, sys, (tx) => tx.selectFrom('dead_letters').select('id').where('message_id', '=', env.messageId).execute());
  expect(rows).toHaveLength(1);
});
