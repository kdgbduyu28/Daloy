import type { AddressInfo } from 'node:net';
import type { Kysely } from 'kysely';
import { seedConnections } from '../../src/connections/seed.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { start } from '../../src/main.js';
import { startConsumer } from '../../src/messaging/consumer.js';
import { newEnvelope } from '../../src/messaging/envelope.js';
import { enqueue } from '../../src/messaging/outbox.js';
import { relayOnce } from '../../src/messaging/relay.js';
import { seedSimulators } from '../../src/sim/seed.js';
import { testBroker, testPrefix } from '../helpers/broker.js';
import { testConfig } from '../helpers/config.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';
import { recordSpans } from '../helpers/tracing.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let rec: ReturnType<typeof recordSpans>;
beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
beforeEach(() => {
  rec = recordSpans();
});
afterEach(async () => {
  await rec.stop();
});
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

test('one trace follows an order from the HTTP request through the outbox and RabbitMQ to the warehouse call', async () => {
  const ids = await resetAndSeed(owner, db);
  const config = { ...testConfig(), port: 0, amqpPrefix: testPrefix() };
  const server = await start(config);
  try {
    const base = `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`;
    await seedSimulators(db, base);
    await seedConnections(db, config.secretsKey, base);

    // Over a real socket, not inject(): the body arrives in chunks, as it does in production.
    const res = await fetch(`${base}/v1/orders`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ids.apiKeys['kape-tayo']}`, 'idempotency-key': 'trace-1', 'content-type': 'application/json', 'x-correlation-id': 'req-1' },
      body: JSON.stringify({
        reference: 'B2B-SECRET-REF',
        customer: { name: 'Maria Santos', email: 'maria@example.test' },
        shipTo: { name: 'Maria Santos', line1: '5 Katipunan Ave.', city: 'Quezon City', province: 'Metro Manila', postalCode: '1108', country: 'PH' },
        lines: [{ sku: 'KAPE-0001', qty: 1, unitPriceMinor: 40000 }],
        currency: 'PHP',
        deliveryNotes: 'Blue gate, ring twice',
      }),
    });
    expect(res.status).toBe(201);
    const { id: orderId } = (await res.json()) as { id: string };

    await expect
      .poll(() => rec.path(rec.named('wms POST /orders')[0]), { timeout: 10_000 })
      .toEqual(['wms POST /orders', 'process wms.submit', 'send wms.submit', 'process workflow.advance', 'send workflow.advance', 'POST /v1/orders']);

    const [request] = rec.named('POST /v1/orders');
    expect(request!.attributes).toMatchObject({ 'daloy.correlation_id': 'req-1', 'http.response.status_code': 201 });
    // From the first message on, the correlation id is the order's: search a trace store by it.
    for (const name of ['send wms.submit', 'process wms.submit', 'wms POST /orders']) {
      expect(rec.named(name)[0]!.attributes['daloy.correlation_id']).toBe(orderId);
    }

    const everything = JSON.stringify(rec.spans().map((s) => [s.name, s.attributes, s.events, s.status]));
    expect(everything).not.toMatch(/Maria|maria@|Katipunan|Blue gate|B2B-SECRET-REF|KAPE-0001/);
    expect(everything).not.toContain(ids.apiKeys['kape-tayo']);
  } finally {
    await server.stop();
  }
});

test('a retry stays in the trace of the attempt that failed', async () => {
  await resetAndSeed(owner, db);
  const tb = await testBroker();
  let calls = 0;
  const stop = await startConsumer({ db, broker: tb.broker, names: tb.names, maxAttempts: 5 }, tb.workQueue, 'trace-consumer', async () => {
    if (++calls === 1) throw new Error('Maria Santos is not home');
  });
  try {
    await withScope(db, { kind: 'system' }, (tx) => enqueue(tx, { exchange: tb.names.commands, routingKey: 'test.work' }, newEnvelope('test.work', {})));
    await relayOnce(db, tb.broker);
    await expect.poll(() => rec.named('process test.work').map((s) => s.attributes['daloy.outcome']), { timeout: 5000 }).toEqual(['retried', 'consumed']);
    const [first, second] = rec.named('process test.work');
    expect(rec.path(second)).toEqual(['process test.work', 'process test.work', 'send test.work']);
    expect(second!.spanContext().traceId).toBe(first!.spanContext().traceId);
    expect(first!.attributes).toMatchObject({ 'daloy.attempt': 1, 'error.type': 'Error' });
    expect(JSON.stringify(first!.attributes)).not.toContain('Maria');
  } finally {
    await stop();
    await tb.cleanup();
  }
});
