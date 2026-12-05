import type { Kysely } from 'kysely';
import type { DB } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import type { Broker, RawMessage } from './broker.js';
import { parseEnvelope, type Envelope } from './envelope.js';
import { ERROR_HEADER, QUEUE_HEADER, type TopologyNames } from './topology.js';

/**
 * Move every parked message into the dead_letters table and ack it, so the
 * dashboard works from Postgres and the broker's queue stays short.
 */
export function startParkingConsumer(deps: {
  db: Kysely<DB>;
  broker: Broker;
  names: TopologyNames;
}): Promise<() => Promise<void>> {
  const { db, broker, names } = deps;

  async function onMessage(raw: RawMessage): Promise<void> {
    const queue = String(raw.headers[QUEUE_HEADER] ?? 'unknown');
    let env: Envelope | null = null;
    try {
      env = parseEnvelope(raw.body);
    } catch {
      env = null;
    }

    await withScope(db, { kind: 'system' }, async (tx) => {
      if (!env) {
        await tx
          .insertInto('dead_letters')
          .values({
            queue,
            raw_body: raw.body.toString('utf8').slice(0, 100_000),
            error: String(raw.headers[ERROR_HEADER] ?? 'unparseable'),
          })
          .execute();
        return;
      }
      const last = env.failures.at(-1);
      await tx
        .insertInto('dead_letters')
        .values({
          queue,
          message_id: env.messageId,
          correlation_id: env.correlationId,
          tenant_id: env.tenantId,
          type: env.type,
          attempt: env.attempt,
          envelope: JSON.stringify(env),
          error: last?.error ?? 'unknown error',
          failures: JSON.stringify(env.failures),
        })
        .onConflict((oc) => oc.column('message_id').where('message_id', 'is not', null).doNothing())
        .execute();
    });
    raw.ack();
  }

  return broker.consume(names.parkingQueue, onMessage);
}
