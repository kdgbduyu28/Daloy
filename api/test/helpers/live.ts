import { PUBLIC_EVENTS } from '../../src/events/publish.js';
import { fanOut } from '../../src/webhooks/fanout.js';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { buildApp } from '../../src/app.js';
import { seedConnections } from '../../src/connections/seed.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { processInbound } from '../../src/inbound/process.js';
import type { Envelope } from '../../src/messaging/envelope.js';
import { carrierTick } from '../../src/sim/carrier/store.js';
import { seedSimulators } from '../../src/sim/seed.js';
import { dispatchDue } from '../../src/sim/webhooks.js';
import { wmsTick } from '../../src/sim/wms/store.js';
import { COMMAND_HANDLERS, pushInventory, type WorkerDeps } from '../../src/workers/commands.js';
import type { CommandType } from '../../src/workflows/contract.js';
import { EarlyEventError, handleWorkflowEvent } from '../../src/workflows/engine.js';
import { fulfillment } from '../../src/workflows/fulfillment.js';
import { testConfig } from './config.js';
import { resetAndSeed, type SeedIds } from './db.js';
import { names } from './flow.js';

type P = Record<string, unknown>;

export interface Live {
  app: FastifyInstance;
  base: string;
  ids: SeedIds;
  deps: WorkerDeps & { db: Kysely<DB> };
  /** The simulated "now": simulators, signatures and the webhook clock all follow it. */
  now: Date;
  /** Messages whose handler threw, as the retry tiers / parking would see them. */
  failures: { type: string; error: Error }[];
  /** Every command type handled, in order. */
  commands: string[];
  close(): Promise<void>;
}

/** A real listening app with the simulators, seeded so partners call it over HTTP. */
export async function startLive(db: Kysely<DB>, owner: Kysely<DB>): Promise<Live> {
  const ids = await resetAndSeed(owner, db);
  const config = testConfig();
  const live = { now: new Date(), failures: [], commands: [] } as unknown as Live;
  const app = await buildApp({ config, db, now: () => live.now });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  await seedSimulators(db, base);
  await seedConnections(db, config.secretsKey, base);
  Object.assign(live, { app, base, ids, deps: { db, names, secretsKey: config.secretsKey }, close: () => app.close() });
  return live;
}

async function handle(live: Live, row: { exchange: string; routing_key: string; envelope: unknown }): Promise<'ok' | 'early'> {
  const env = row.envelope as Envelope<P>;
  const d = live.deps;
  try {
    await withScope(d.db, { kind: 'system' }, async (tx) => {
      // Public business events go to the webhook fan-out, as their queue binding does.
      if (row.exchange.endsWith('.events') && (PUBLIC_EVENTS as readonly string[]).includes(env.type)) {
        await fanOut(tx, env);
        return;
      }
      if (row.exchange.endsWith('.events')) {
        await handleWorkflowEvent(tx, { names, now: () => live.now }, fulfillment, env);
        return;
      }
      live.commands.push(env.type);
      if (env.type === 'partner.webhook') await processInbound(tx, d, env);
      else if (env.type === 'channel.inventory') await pushInventory(tx, d, env);
      else await COMMAND_HANDLERS[env.type as CommandType](tx, d, env);
    });
    return 'ok';
  } catch (err) {
    if (err instanceof EarlyEventError) return 'early';
    live.failures.push({ type: env.type, error: err as Error });
    return 'ok';
  }
}

/**
 * Run everything that is due at live.now until nothing moves: partner webhooks out, the outbox
 * into the real handlers (commands hit the simulators over HTTP). Early events are retried.
 */
export async function drain(live: Live, rounds = 60): Promise<void> {
  const db = live.deps.db;
  let early: { exchange: string; routing_key: string; envelope: unknown }[] = [];
  for (let i = 0; i < rounds; i++) {
    const hooks = await dispatchDue(db, live.now, { speed: 1 });
    const rows = await withScope(db, { kind: 'system' }, async (tx) => {
      const r = await tx.selectFrom('outbox').selectAll().where('sent_at', 'is', null).orderBy('id').execute();
      if (r.length) await tx.updateTable('outbox').set({ sent_at: new Date() }).where('id', 'in', r.map((x) => x.id)).execute();
      return r;
    });
    const batch = [...rows, ...early];
    early = [];
    for (const row of batch) if ((await handle(live, row)) === 'early') early.push(row);
    if (rows.length === 0 && hooks.delivered + hooks.retried + hooks.failed === 0 && early.length === batch.length) return;
  }
  throw new Error('drain did not settle');
}

/** Move simulated time forward, letting the warehouse and courier progress, then drain. */
export async function advance(live: Live, minutes: number, step = 1): Promise<void> {
  for (let m = 0; m < minutes; m += step) {
    live.now = new Date(live.now.getTime() + step * 60_000);
    await wmsTick(live.deps.db, live.now, { speed: 1 });
    await carrierTick(live.deps.db, live.now, { speed: 1 });
    await drain(live);
  }
}
