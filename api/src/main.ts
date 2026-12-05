import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { createDb } from './db/client.js';
import { AmqpBroker } from './messaging/amqp-broker.js';
import { startParkingConsumer } from './messaging/parking.js';
import { startRelay } from './messaging/relay.js';
import { declareTopology, type TopologyNames, type WorkQueue } from './messaging/topology.js';
import { startSimClock } from './sim/clock.js';

/** Business work queues; Plans 3–4 add theirs here. */
export const WORK_QUEUES: WorkQueue[] = [];

/**
 * One process runs the API, the outbox relay and the consumers (spec §5).
 * They are separate modules so they could be split into separate processes later.
 */
export async function start(config: Config): Promise<{ app: FastifyInstance; stop(): Promise<void> }> {
  const db = createDb(config.databaseUrl);
  const app = await buildApp({ config, db });
  const log = (msg: string, err?: unknown) => app.log.warn({ err }, msg);

  let names!: TopologyNames;
  const declare = () =>
    broker.setup(async (ch) => {
      names = await declareTopology(ch, config.amqpPrefix, config.retryDelaysMs, WORK_QUEUES);
    });
  const broker = await AmqpBroker.connect(config.amqpUrl, { onReconnect: declare, log });
  await declare();

  const relay = startRelay(db, broker, { onError: (err) => log('outbox relay failed; will retry', err) });
  const stopParking = await startParkingConsumer({ db, broker, names });

  await app.listen({ port: config.port, host: '0.0.0.0' });
  const clock = config.sim.enabled
    ? startSimClock(db, config.sim, { onError: (tick, err) => log(`simulator ${tick} tick failed`, err) })
    : null;

  let stopping: Promise<void> | null = null;
  return {
    app,
    stop() {
      stopping ??= (async () => {
        await clock?.stop(); // simulated partners stop first
        await app.close(); // then stop taking requests
        await stopParking();
        await relay.stop(); // finishes the batch in flight
        await broker.close();
        await db.destroy();
      })();
      return stopping;
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await start(loadConfig(process.env));
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      server.app.log.info(`${signal}: shutting down`);
      void server.stop().then(() => process.exit(0));
    });
  }
}
