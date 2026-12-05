// Failure modes found in the Plan 1 review: each test reproduces one.
import type { Kysely } from 'kysely';
import { createDb } from '../../src/db/client.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { AmqpBroker } from '../../src/messaging/amqp-broker.js';
import type { Broker, RawMessage } from '../../src/messaging/broker.js';
import { startConsumer } from '../../src/messaging/consumer.js';
import { newEnvelope } from '../../src/messaging/envelope.js';
import { UnroutableError } from '../../src/messaging/errors.js';
import { enqueue } from '../../src/messaging/outbox.js';
import { startParkingConsumer } from '../../src/messaging/parking.js';
import { relayOnce } from '../../src/messaging/relay.js';
import { topologyNames } from '../../src/messaging/topology.js';
import { collect, testBroker, type TestBroker } from '../helpers/broker.js';
import { requireEnv } from '../helpers/config.js';
import { appDb, ownerDb, resetDb } from '../helpers/db.js';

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

const until = async (fn: () => boolean | Promise<boolean>, ms = 8000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
};
const deadLetters = () => withScope(db, sys, (tx) => tx.selectFrom('dead_letters').selectAll().execute());

/** A Broker whose consume() hands us the callback so a test can deliver fake messages. */
function fakeBroker() {
  const published: { target: unknown; env: unknown }[] = [];
  let handler: ((raw: RawMessage) => Promise<void>) | null = null;
  const broker: Broker = {
    publish: async (target, env) => void published.push({ target, env }),
    publishRaw: async (target, body) => void published.push({ target, env: body }),
    consume: async (_q, f) => {
      handler = f;
      return async () => undefined;
    },
    close: async () => undefined,
  };
  return { broker, published, deliver: (raw: RawMessage) => handler!(raw) };
}

describe('parking never loops', () => {
  test('an envelope the database rejects (NUL in payload) still becomes a dead letter', async () => {
    stops.push(await startParkingConsumer({ db, broker: tb.broker, names: tb.names }));
    const env = newEnvelope('test.work', { note: 'bad\u0000byte' });
    await tb.broker.publish({ exchange: tb.names.parkingX, routingKey: '' }, env, { 'x-daloy-queue': tb.workQueue });
    await until(async () => (await deadLetters()).length === 1);
    const [row] = await deadLetters();
    expect(row!.raw_body).toContain('bad');
    expect(row!.error).toMatch(/could not store/);
  });

  test('a raw body with a NUL byte becomes a dead letter', async () => {
    stops.push(await startParkingConsumer({ db, broker: tb.broker, names: tb.names }));
    await tb.broker.publishRaw({ exchange: tb.names.parkingX, routingKey: '' }, Buffer.from([0x61, 0x00, 0x62]), {
      'x-daloy-queue': tb.workQueue,
      'x-daloy-error': 'unparseable',
    });
    await until(async () => (await deadLetters()).length === 1);
  });
});

describe('consumer ack and reroute', () => {
  const raw = (body: unknown, onAck: () => void): RawMessage => ({
    body: Buffer.from(JSON.stringify(body)),
    headers: {},
    ack: onAck,
  });

  test('a failed ack after a successful handler does not reroute the message', async () => {
    const f = fakeBroker();
    let calls = 0;
    await startConsumer({ db, broker: f.broker, names: tb.names, maxAttempts: 5 }, 'q', 'ack-test', async () => void calls++);
    await expect(
      f.deliver(raw(newEnvelope('test.work', {}), () => {
        throw new Error('Channel closed');
      })),
    ).rejects.toThrow('Channel closed');
    expect(calls).toBe(1);
    expect(f.published).toHaveLength(0);
  });

  test('database down: one retry publish, and the original is acked', async () => {
    const f = fakeBroker();
    const deadDb = createDb('postgres://nobody:x@127.0.0.1:1/none', 1);
    let acked = 0;
    await startConsumer({ db: deadDb, broker: f.broker, names: tb.names, maxAttempts: 5 }, 'q', 'db-down', async () => undefined);
    await f.deliver(raw(newEnvelope('test.work', {}), () => void acked++));
    expect(f.published).toHaveLength(1);
    expect(acked).toBe(1);
    await deadDb.destroy();
  });
});

describe('broker channels and routing', () => {
  test('publish channel recovers after the broker closes it', async () => {
    await expect(
      tb.broker.publish({ exchange: `${tb.prefix}.no-such-exchange`, routingKey: 'x' }, newEnvelope('x', {})),
    ).rejects.toThrow();
    const c = await collect(tb.broker, tb.workQueue);
    await tb.broker.publish({ exchange: tb.names.commands, routingKey: 'test.work' }, newEnvelope('test.work', {}));
    await c.waitFor(1);
    await c.stop();
  });

  test('a consumer whose channel closes keeps consuming', async () => {
    const c = await collect(tb.broker, tb.workQueue);
    await tb.broker.__closeConsumerChannels();
    await new Promise((r) => setTimeout(r, 300));
    await tb.broker.publish({ exchange: tb.names.commands, routingKey: 'test.work' }, newEnvelope('test.work', {}));
    await c.waitFor(1);
    await c.stop();
  });

  test('a message no queue would receive is rejected as unroutable', async () => {
    await expect(
      tb.broker.publish({ exchange: tb.names.commands, routingKey: 'nobody.listens' }, newEnvelope('x', {})),
    ).rejects.toBeInstanceOf(UnroutableError);
  });

  test('relay turns an unroutable outbox row into a dead letter and keeps going', async () => {
    const c = await collect(tb.broker, tb.workQueue);
    await withScope(db, sys, async (tx) => {
      await enqueue(tx, { exchange: '', routingKey: `${tb.prefix}.gone` }, newEnvelope('test.work', { n: 1 }));
      await enqueue(tx, { exchange: tb.names.commands, routingKey: 'test.work' }, newEnvelope('test.work', { n: 2 }));
    });
    expect(await relayOnce(db, tb.broker)).toBe(2);
    await c.waitFor(1);
    const dl = await deadLetters();
    expect(dl).toHaveLength(1);
    expect(dl[0]).toMatchObject({ error: 'unroutable', queue: `${tb.prefix}.gone` });
    await c.stop();
  });

  test('publish gives up after the timeout while the broker is unavailable', async () => {
    const b = await AmqpBroker.connect(requireEnv('TEST_AMQP_URL'), { publishTimeoutMs: 200 });
    b.__simulateOutage();
    const started = Date.now();
    await expect(b.publish({ exchange: '', routingKey: 'x' }, newEnvelope('x', {}))).rejects.toThrow(/unavailable/);
    expect(Date.now() - started).toBeLessThan(2000);
    await b.close();
  });

  test('a failed reconnect step does not leak a connection', async () => {
    let failOnce = true;
    const names = topologyNames(tb.prefix, 4);
    const b = await AmqpBroker.connect(requireEnv('TEST_AMQP_URL'), {
      onReconnect: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error('topology failed');
        }
      },
    });
    await b.__dropConnection();
    expect(b.__liveConnections()).toBe(1);
    await b.publish({ exchange: names.commands, routingKey: 'test.work' }, newEnvelope('x', {}));
    await b.close();
  }, 30_000);
});
