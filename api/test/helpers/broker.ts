import { randomBytes } from 'node:crypto';
import { AmqpBroker } from '../../src/messaging/amqp-broker.js';
import type { RawMessage } from '../../src/messaging/broker.js';
import { parseEnvelope, type Envelope } from '../../src/messaging/envelope.js';
import { declareTopology, type TopologyNames, type WorkQueue } from '../../src/messaging/topology.js';
import { requireEnv } from './config.js';

export const FAST_DELAYS = [100, 200, 300, 400];

export function testPrefix(): string {
  return `t_${randomBytes(4).toString('hex')}`;
}

export interface TestBroker {
  broker: AmqpBroker;
  prefix: string;
  names: TopologyNames;
  workQueue: string;
  cleanup(): Promise<void>;
}

/** A broker with a fresh prefixed topology and one work queue bound to commands/'test.work'. */
export async function testBroker(delays = FAST_DELAYS): Promise<TestBroker> {
  const prefix = testPrefix();
  const workQueue = `${prefix}.test.work`;
  const queues: WorkQueue[] = [{ name: workQueue, bindings: [{ exchange: 'commands', routingKey: 'test.work' }] }];
  let names!: TopologyNames;
  const broker = await AmqpBroker.connect(requireEnv('TEST_AMQP_URL'), {
    onReconnect: () => broker.setup(async (ch) => void (await declareTopology(ch, prefix, delays, queues))),
  });
  await broker.setup(async (ch) => {
    names = await declareTopology(ch, prefix, delays, queues);
  });
  return {
    broker,
    prefix,
    names,
    workQueue,
    async cleanup() {
      await broker.setup(async (ch) => {
        for (const q of [workQueue, names.parkingQueue, ...names.tierQueues]) await ch.deleteQueue(q);
        for (const x of [names.events, names.commands, names.returnX, names.parkingX]) await ch.deleteExchange(x);
      });
      await broker.close();
    },
  };
}

/** Collect messages from a queue; `next()` resolves with the next one (or rejects after timeoutMs). */
export async function collect(broker: AmqpBroker, queue: string) {
  const got: { env: Envelope | null; raw: RawMessage }[] = [];
  const waiters: (() => void)[] = [];
  const stop = await broker.consume(queue, async (raw) => {
    let env: Envelope | null = null;
    try {
      env = parseEnvelope(raw.body);
    } catch {
      env = null;
    }
    got.push({ env, raw });
    raw.ack();
    waiters.splice(0).forEach((w) => w());
  });
  return {
    got,
    stop,
    async waitFor(count: number, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (got.length < count) {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`timed out waiting for ${count} messages on ${queue}, got ${got.length}`);
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.min(left, 200));
          waiters.push(() => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      return got;
    },
  };
}
