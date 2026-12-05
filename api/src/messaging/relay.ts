import type { Kysely } from 'kysely';
import type { DB } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import type { Broker } from './broker.js';
import type { Envelope } from './envelope.js';
import { logEvent } from './events-log.js';

/**
 * Publish one batch of unsent outbox rows, oldest first. Rows are locked with
 * SKIP LOCKED, so two relays (e.g. old and new process during a deploy) never
 * take the same row. A crash after the broker confirms but before the commit
 * republishes those rows; consumers dedupe by messageId.
 */
export async function relayOnce(db: Kysely<DB>, broker: Broker, batchSize = 100): Promise<number> {
  let failure: unknown = null;
  const sent = await withScope(db, { kind: 'system' }, async (tx) => {
    const rows = await tx
      .selectFrom('outbox')
      .select(['id', 'exchange', 'routing_key', 'headers', 'envelope'])
      .where('sent_at', 'is', null)
      .orderBy('id')
      .limit(batchSize)
      .forUpdate()
      .skipLocked()
      .execute();

    const confirmed: number[] = [];
    for (const row of rows) {
      const env = row.envelope as Envelope;
      try {
        await broker.publish({ exchange: row.exchange, routingKey: row.routing_key }, env, row.headers);
      } catch (err) {
        failure = err; // stop here; keep what was confirmed, leave the rest for the next run
        break;
      }
      confirmed.push(row.id);
      await logEvent(tx, { env, event: 'published', queue: row.routing_key, detail: { exchange: row.exchange } });
    }
    if (confirmed.length) {
      await tx.updateTable('outbox').set({ sent_at: new Date() }).where('id', 'in', confirmed).execute();
    }
    return confirmed.length;
  });
  if (failure) throw failure;
  return sent;
}

/** Poll the outbox until stopped. Drains full batches without waiting. */
export function startRelay(
  db: Kysely<DB>,
  broker: Broker,
  opts: { intervalMs?: number; batchSize?: number; onError?: (err: unknown) => void } = {},
): { stop(): Promise<void> } {
  const interval = opts.intervalMs ?? 500;
  const batch = opts.batchSize ?? 100;
  let stopped = false;
  let wake: (() => void) | null = null;

  const loop = (async () => {
    while (!stopped) {
      let n = 0;
      try {
        n = await relayOnce(db, broker, batch);
      } catch (err) {
        opts.onError?.(err);
      }
      if (n < batch && !stopped) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, interval);
        });
        wake = null;
      }
    }
  })();

  return {
    async stop() {
      stopped = true;
      wake?.();
      await loop;
    },
  };
}
