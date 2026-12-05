import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import type { Broker } from '../../src/messaging/broker.js';
import { newEnvelope } from '../../src/messaging/envelope.js';
import { enqueue } from '../../src/messaging/outbox.js';
import { relayOnce } from '../../src/messaging/relay.js';
import { collect, testBroker, type TestBroker } from '../helpers/broker.js';
import { appDb, ownerDb, resetDb } from '../helpers/db.js';

const sys = { kind: 'system' } as const;
let db: Kysely<DB>;
let db2: Kysely<DB>;
let owner: Kysely<DB>;
let tb: TestBroker;

beforeAll(() => {
  db = appDb();
  db2 = appDb();
  owner = ownerDb();
});
beforeEach(async () => {
  await resetDb(owner);
  tb = await testBroker();
});
afterEach(async () => {
  await tb.cleanup();
});
afterAll(async () => {
  await db.destroy();
  await db2.destroy();
  await owner.destroy();
});

const target = () => ({ exchange: tb.names.commands, routingKey: 'test.work' });

async function enqueueN(n: number) {
  await withScope(db, sys, async (tx) => {
    for (let i = 1; i <= n; i++) await enqueue(tx, target(), newEnvelope('test.work', { n: i }));
  });
}

test('rolled-back transaction publishes nothing', async () => {
  await expect(
    withScope(db, sys, async (tx) => {
      await enqueue(tx, target(), newEnvelope('test.work', { n: 1 }));
      throw new Error('rollback');
    }),
  ).rejects.toThrow('rollback');
  expect(await relayOnce(db, tb.broker)).toBe(0);
});

test('committed rows are published once, in order, and marked sent', async () => {
  const c = await collect(tb.broker, tb.workQueue);
  await enqueueN(3);
  expect(await relayOnce(db, tb.broker)).toBe(3);
  const got = await c.waitFor(3);
  expect(got.map((m) => (m.env!.payload as { n: number }).n)).toEqual([1, 2, 3]);
  expect(await relayOnce(db, tb.broker)).toBe(0);
  await c.stop();
});

test('two relays at once publish each row exactly once', async () => {
  const c = await collect(tb.broker, tb.workQueue);
  await enqueueN(50);
  const [a, b] = await Promise.all([relayOnce(db, tb.broker, 10), relayOnce(db2, tb.broker, 10)]);
  let total = a + b;
  while (total < 50) {
    const [x, y] = await Promise.all([relayOnce(db, tb.broker, 10), relayOnce(db2, tb.broker, 10)]);
    if (x + y === 0) break;
    total += x + y;
  }
  expect(total).toBe(50);
  const got = await c.waitFor(50);
  expect(new Set(got.map((m) => m.env!.messageId)).size).toBe(50);
  await new Promise((r) => setTimeout(r, 300));
  expect(c.got).toHaveLength(50);
  await c.stop();
});

test('publish failure leaves remaining rows unsent', async () => {
  let calls = 0;
  const flaky: Broker = {
    publish: async (t, env, h) => {
      calls++;
      if (calls === 2) throw new Error('broker down');
      return tb.broker.publish(t, env, h);
    },
    publishRaw: (t, b, h) => tb.broker.publishRaw(t, b, h),
    consume: (q, f, o) => tb.broker.consume(q, f, o),
    close: async () => undefined,
  };
  await enqueueN(3);
  await expect(relayOnce(db, flaky)).rejects.toThrow('broker down');
  const rows = await withScope(db, sys, (tx) =>
    tx.selectFrom('outbox').select(['id', 'sent_at']).orderBy('id').execute(),
  );
  expect(rows.map((r) => r.sent_at !== null)).toEqual([true, false, false]);
});

test('published rows write a message_events row', async () => {
  await enqueueN(2);
  await relayOnce(db, tb.broker);
  const events = await withScope(db, sys, (tx) =>
    tx.selectFrom('message_events').select(['event', 'type']).execute(),
  );
  expect(events).toEqual([
    { event: 'published', type: 'test.work' },
    { event: 'published', type: 'test.work' },
  ]);
});

test('enqueue keeps the correlation id of the request context', async () => {
  const { runWithContext } = await import('../../src/context.js');
  await runWithContext({ correlationId: 'corr-42' }, () =>
    withScope(db, sys, (tx) => enqueue(tx, target(), newEnvelope('test.work', {}))),
  );
  const row = await withScope(db, sys, (tx) => tx.selectFrom('outbox').select('envelope').executeTakeFirstOrThrow());
  expect((row.envelope as { correlationId: string }).correlationId).toBe('corr-42');
});
