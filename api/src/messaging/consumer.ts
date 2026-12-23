import type { Kysely } from 'kysely';
import { runWithContext } from '../context.js';
import type { Tx } from '../db/client.js';
import type { DB } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import type { Broker, RawMessage } from './broker.js';
import { parseEnvelope, type Envelope, type Failure } from './envelope.js';
import { PermanentError, UnparseableMessageError } from './errors.js';
import { logEvent } from './events-log.js';
import { ERROR_HEADER, QUEUE_HEADER, TARGET_HEADER, type TopologyNames } from './topology.js';
import { consumeSpan, failSpan, traceHeaders } from '../tracing.js';

export type Handler<P> = (tx: Tx, env: Envelope<P>) => Promise<void>;

export interface ConsumerOptions<P> {
  /** Best effort, after the failed handler's transaction has ended (e.g. connection health). */
  onFailure?: (env: Envelope<P>, err: unknown) => Promise<void>;
}

export interface ConsumerDeps {
  db: Kysely<DB>;
  broker: Broker;
  names: TopologyNames;
  /** 1 + number of retry tiers. */
  maxAttempts: number;
}

/**
 * At-least-once handling for one queue:
 * - dedupe: (consumerName, messageId) is recorded in the handler's own transaction,
 *   so a duplicate delivery is skipped and a failed attempt leaves no record;
 * - transient failure: republished to the retry tier for this attempt (30 s, 2 min, …);
 * - PermanentError or the last attempt: published to parking;
 * - the original is acked only after the handler's commit or the reroute's
 *   publish is confirmed. If the reroute publish itself fails, the error
 *   propagates and the broker adapter requeues the original.
 * - The ack is outside the error handling: a failed ack (channel closed) must
 *   never be mistaken for a handler failure and rerouted.
 * - Event-log rows for retries and parking are best effort: once the reroute
 *   is confirmed, a database outage must not cause the original to be requeued
 *   and published again (which would multiply messages).
 */
export async function startConsumer<P>(
  deps: ConsumerDeps,
  queue: string,
  consumerName: string,
  handler: Handler<P>,
  opts: ConsumerOptions<P> = {},
): Promise<() => Promise<void>> {
  const { db, broker, names, maxAttempts } = deps;
  const parking = { exchange: names.parkingX, routingKey: '' };

  async function onMessage(raw: RawMessage): Promise<void> {
    let env: Envelope<P>;
    try {
      env = parseEnvelope(raw.body) as Envelope<P>;
    } catch (err) {
      if (!(err instanceof UnparseableMessageError)) throw err;
      await broker.publishRaw(parking, raw.body, { [QUEUE_HEADER]: queue, [ERROR_HEADER]: 'unparseable' });
      raw.ack();
      return;
    }

    const handle = () => consumeSpan(queue, env, raw.headers, async (span) => {
      let failed: unknown = null;
      let outcome: 'consumed' | 'skipped_duplicate' | 'retried' | 'parked' = 'consumed';
      try {
        await withScope(db, { kind: 'system' }, async (tx) => {
          const fresh = await tx
            .insertInto('processed_messages')
            .values({ consumer: consumerName, message_id: env.messageId })
            .onConflict((oc) => oc.doNothing())
            .returning('message_id')
            .executeTakeFirst();
          if (!fresh) {
            outcome = 'skipped_duplicate';
            await logEvent(tx, { env, event: 'skipped_duplicate', queue });
            return;
          }
          await handler(tx, env);
          await logEvent(tx, { env, event: 'consumed', queue });
        });
      } catch (err) {
        failed = err;
      }
      if (failed !== null) {
        // After the handler's transaction has rolled back and released its connection: a hook
        // that ran inside it and asked the pool for a second connection could wait forever.
        if (opts.onFailure) await opts.onFailure(env, failed).catch(() => undefined);
        failSpan(span, failed);
        outcome = await reroute(env, failed);
      }
      span.setAttribute('daloy.outcome', outcome);
      raw.ack();
    });
    await runWithContext({ correlationId: env.correlationId, tenantId: env.tenantId }, handle);
  }

  async function bestEffortLog(env: Envelope<P>, event: 'parked' | 'retried', detail: object): Promise<void> {
    try {
      await withScope(db, { kind: 'system' }, (tx) => logEvent(tx, { env, event, queue, detail }));
    } catch {
      /* the message itself is safely rerouted; only its timeline entry is missing */
    }
  }

  /** Runs inside the failed delivery's span, so the next attempt continues the same trace. */
  async function reroute(env: Envelope<P>, err: unknown): Promise<'retried' | 'parked'> {
    const permanent = err instanceof PermanentError;
    const failure: Failure = {
      at: new Date().toISOString(),
      attempt: env.attempt,
      error: err instanceof Error ? err.message : String(err),
      permanent,
    };
    const next: Envelope<P> = { ...env, failures: [...env.failures, failure] };

    if (permanent || env.attempt >= maxAttempts) {
      await broker.publish(parking, next, { [QUEUE_HEADER]: queue, ...traceHeaders() });
      await bestEffortLog(next, 'parked', { error: failure.error, permanent });
      return 'parked';
    }

    const tier = names.tierQueues[env.attempt - 1] ?? names.tierQueues.at(-1)!;
    const retry: Envelope<P> = { ...next, attempt: env.attempt + 1 };
    await broker.publish({ exchange: '', routingKey: tier }, retry, { [TARGET_HEADER]: queue, ...traceHeaders() });
    await bestEffortLog(next, 'retried', { error: failure.error, tier });
    return 'retried';
  }

  return broker.consume(queue, onMessage);
}
