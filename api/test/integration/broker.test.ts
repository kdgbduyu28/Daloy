import { newEnvelope } from '../../src/messaging/envelope.js';
import { declareTopology } from '../../src/messaging/topology.js';
import { collect, FAST_DELAYS, testBroker, type TestBroker } from '../helpers/broker.js';

let tb: TestBroker;

beforeEach(async () => {
  tb = await testBroker();
});
afterEach(async () => {
  await tb.cleanup();
});

test('declareTopology twice is harmless', async () => {
  await tb.broker.setup(async (ch) => {
    await declareTopology(ch, tb.prefix, FAST_DELAYS, [{ name: tb.workQueue, bindings: [] }]);
  });
});

test('topology names use the prefix and one tier queue per delay', () => {
  expect(tb.names.tierQueues).toEqual([0, 1, 2, 3].map((i) => `${tb.prefix}.retry.${i}`));
  expect(tb.names.parkingQueue).toBe(`${tb.prefix}.parking`);
});

test('publish → consume round trip with confirms', async () => {
  const c = await collect(tb.broker, tb.workQueue);
  const env = newEnvelope('test.work', { n: 1 });
  await tb.broker.publish({ exchange: tb.names.commands, routingKey: 'test.work' }, env);
  const [m] = await c.waitFor(1);
  expect(m!.env).toEqual(env);
  expect(m!.raw.headers).toBeDefined();
  await c.stop();
});

test('a message in tier 0 returns to its work queue after the TTL', async () => {
  const c = await collect(tb.broker, tb.workQueue);
  const env = newEnvelope('test.work', { n: 2 });
  const started = Date.now();
  await tb.broker.publish({ exchange: '', routingKey: tb.names.tierQueues[0]! }, env, {
    'x-daloy-target': tb.workQueue,
  });
  const [m] = await c.waitFor(1, 2000);
  expect(m!.env!.messageId).toBe(env.messageId);
  expect(Date.now() - started).toBeGreaterThanOrEqual(FAST_DELAYS[0]! - 20);
  await c.stop();
});

test('reconnects after the connection drops and keeps consuming', async () => {
  const c = await collect(tb.broker, tb.workQueue);
  await tb.broker.__dropConnection();
  const env = newEnvelope('test.work', { n: 3 });
  await tb.broker.publish({ exchange: tb.names.commands, routingKey: 'test.work' }, env);
  const got = await c.waitFor(1, 10_000);
  expect(got[0]!.env!.messageId).toBe(env.messageId);
  await c.stop();
});
