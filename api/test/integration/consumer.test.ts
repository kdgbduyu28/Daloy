import type { Kysely } from 'kysely';
import { audit } from '../../src/audit.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { startConsumer, type Handler } from '../../src/messaging/consumer.js';
import { newEnvelope, type Envelope } from '../../src/messaging/envelope.js';
import { PermanentError } from '../../src/messaging/errors.js';
import { ERROR_HEADER, QUEUE_HEADER } from '../../src/messaging/topology.js';
import { collect, testBroker, type TestBroker } from '../helpers/broker.js';
import { appDb, ownerDb, resetDb } from '../helpers/db.js';
import { createDb } from '../../src/db/client.js';
import { requireEnv } from '../helpers/config.js';

const sys = { kind: 'system' } as const;
let db: Kysely<DB>;
let owner: Kysely<DB>;
let tb: TestBroker;
let stops: (() => Promise<void>)[];

beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
beforeEach(async () => {
  await resetDb(owner);
  tb = await testBroker();
  stops = [];
});
afterEach(async () => {
  for (const s of stops) await s();
  await tb.cleanup();
});
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

async function consume(handler: Handler<unknown>) {
  stops.push(
    await startConsumer({ db, broker: tb.broker, names: tb.names, maxAttempts: 5 }, tb.workQueue, 'test-consumer', handler),
  );
}
const send = (env: Envelope) => tb.broker.publish({ exchange: tb.names.commands, routingKey: 'test.work' }, env);
const events = () =>
  withScope(db, sys, (tx) => tx.selectFrom('message_events').select(['event', 'attempt']).orderBy('id').execute());
const until = async (fn: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
};

test('same messageId delivered twice runs the handler once', async () => {
  let calls = 0;
  await consume(async () => void calls++);
  const env = newEnvelope('test.work', { n: 1 });
  await send(env);
  await send(env);
  await until(async () => (await events()).length === 2);
  expect(calls).toBe(1);
  expect((await events()).map((e) => e.event).sort()).toEqual(['consumed', 'skipped_duplicate']);
});

test('transient failure is retried with a higher attempt and succeeds', async () => {
  const seen: Envelope[] = [];
  await consume(async (_tx, env) => {
    seen.push(env);
    if (env.attempt === 1) throw new Error('timeout talking to WMS');
  });
  await send(newEnvelope('test.work', {}));
  await until(() => seen.length === 2);
  expect(seen.map((e) => e.attempt)).toEqual([1, 2]);
  expect(seen[1]!.failures).toHaveLength(1);
  expect(seen[1]!.failures[0]).toMatchObject({ attempt: 1, error: 'timeout talking to WMS', permanent: false });
});

test('after 5 failed attempts the message is parked with all 5 failures', async () => {
  const parked = await collect(tb.broker, tb.names.parkingQueue);
  await consume(async () => {
    throw new Error('boom');
  });
  await send(newEnvelope('test.work', {}));
  const [p] = await parked.waitFor(1, 8000);
  expect(p!.env!.attempt).toBe(5);
  expect(p!.env!.failures.map((f) => f.attempt)).toEqual([1, 2, 3, 4, 5]);
  expect(p!.raw.headers[QUEUE_HEADER]).toBe(tb.workQueue);
  // the 'parked' event row is written just after the parking publish is confirmed
  await until(async () => (await events()).some((e) => e.event === 'parked'));
  const ev = (await events()).map((e) => e.event);
  expect(ev.filter((e) => e === 'retried')).toHaveLength(4);
  expect(ev.at(-1)).toBe('parked');
  await parked.stop();
});

test('PermanentError parks immediately', async () => {
  const parked = await collect(tb.broker, tb.names.parkingQueue);
  let calls = 0;
  await consume(async () => {
    calls++;
    throw new PermanentError('unknown SKU KT-999');
  });
  await send(newEnvelope('test.work', {}));
  const [p] = await parked.waitFor(1);
  expect(calls).toBe(1);
  expect(p!.env!.attempt).toBe(1);
  expect(p!.env!.failures[0]).toMatchObject({ permanent: true, error: 'unknown SKU KT-999' });
  await parked.stop();
});

test('unparseable body is parked, not retried', async () => {
  const parked = await collect(tb.broker, tb.names.parkingQueue);
  let calls = 0;
  await consume(async () => void calls++);
  await tb.broker.publishRaw({ exchange: tb.names.commands, routingKey: 'test.work' }, Buffer.from('not json'));
  const [p] = await parked.waitFor(1);
  expect(p!.env).toBeNull();
  expect(p!.raw.body.toString()).toBe('not json');
  expect(p!.raw.headers[ERROR_HEADER]).toBe('unparseable');
  expect(p!.raw.headers[QUEUE_HEADER]).toBe(tb.workQueue);
  expect(calls).toBe(0);
  await parked.stop();
});

test('handler side effects roll back on failure', async () => {
  const seen: number[] = [];
  await consume(async (tx, env) => {
    seen.push(env.attempt);
    await audit(tx, { actorId: null, action: 'test.effect' });
    if (env.attempt === 1) throw new Error('fail after writing');
  });
  await send(newEnvelope('test.work', {}));
  await until(() => seen.length === 2);
  await until(async () => (await events()).some((e) => e.event === 'consumed'));
  const rows = await withScope(db, sys, (tx) =>
    tx.selectFrom('audit_log').select('action').where('action', '=', 'test.effect').execute(),
  );
  expect(rows).toHaveLength(1); // only the successful attempt's write survived
});

test('the handler runs inside the message correlation context', async () => {
  const { currentContext } = await import('../../src/context.js');
  let seenCorrelation: string | undefined;
  await consume(async () => {
    seenCorrelation = currentContext()?.correlationId;
  });
  await send(newEnvelope('test.work', {}, { correlationId: 'order-77' }));
  await until(() => seenCorrelation !== undefined);
  expect(seenCorrelation).toBe('order-77');
});

test('the failure hook runs after the handler transaction ends, so it cannot deadlock a full pool', async () => {
  // One connection: a hook that ran inside the handler's transaction would wait for a second forever.
  const tiny = createDb(requireEnv('TEST_DATABASE_URL'), 1);
  const hooked: string[] = [];
  try {
    stops.push(
      await startConsumer(
        { db: tiny, broker: tb.broker, names: tb.names, maxAttempts: 5 },
        tb.workQueue,
        'test-consumer',
        async () => {
          throw new Error('carrier answered 500');
        },
        {
          onFailure: async (env, err) => {
            await withScope(tiny, sys, (tx) => audit(tx, { actorId: null, action: 'test.failure_recorded', targetType: 'message', targetId: env.messageId }));
            hooked.push((err as Error).message);
          },
        },
      ),
    );
    await send(newEnvelope('test.work', {}));
    await until(() => hooked.length >= 1, 3000);
    expect(hooked[0]).toBe('carrier answered 500');
    await until(async () => (await events()).some((e) => e.event === 'retried'), 3000);
  } finally {
    for (const s of stops.splice(0)) await s();
    await tiny.destroy();
  }
});
