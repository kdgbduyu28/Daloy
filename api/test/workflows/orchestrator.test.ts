import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { AmqpBroker } from '../../src/messaging/amqp-broker.js';
import { relayOnce } from '../../src/messaging/relay.js';
import { declareTopology, type TopologyNames } from '../../src/messaging/topology.js';
import { receiveOrder } from '../../src/orders/intake.js';
import { commandQueue, startOrchestrator, workQueues } from '../../src/workflows/orchestrator.js';
import { collect, FAST_DELAYS, testPrefix } from '../helpers/broker.js';
import { requireEnv } from '../helpers/config.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';
import { canonical } from '../helpers/flow.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

test('intake → relay → orchestrator → a wms.submit command on its queue', async () => {
  const ids = await resetAndSeed(owner, db);
  const prefix = testPrefix();
  const queues = workQueues(prefix);
  const broker = await AmqpBroker.connect(requireEnv('TEST_AMQP_URL'));
  let names!: TopologyNames;
  await broker.setup(async (ch) => {
    names = await declareTopology(ch, prefix, FAST_DELAYS, queues);
  });
  const stop = await startOrchestrator({ db, broker, names, prefix, maxAttempts: 5 });
  const got = await collect(broker, commandQueue(prefix, 'wms.submit'));
  try {
    const { orderId } = await withScope(db, { kind: 'system' }, (tx) => receiveOrder(tx, names, ids.tenants['kape-tayo'], canonical()));
    const deadline = Date.now() + 8000;
    while (got.got.length === 0 && Date.now() < deadline) {
      await relayOnce(db, broker);
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(got.got[0]?.env).toMatchObject({ type: 'wms.submit', correlationId: orderId, payload: { clientCode: 'KAPE', attempt: 1 } });
  } finally {
    await got.stop();
    await stop();
    await broker.setup(async (ch) => {
      for (const q of [...queues.map((q) => q.name), names.parkingQueue, ...names.tierQueues]) await ch.deleteQueue(q);
      for (const x of [names.events, names.commands, names.returnX, names.parkingX]) await ch.deleteExchange(x);
    });
    await broker.close();
  }
});
