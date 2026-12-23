import type { Tx } from '../db/client.js';
import type { PublishTarget } from './broker.js';
import type { Envelope } from './envelope.js';
import { traceHeaders } from '../tracing.js';

/**
 * Queue a message in the caller's transaction. It is published by the relay
 * only if that transaction commits, so a state change and the messages it
 * causes can never disagree. The current trace is stored with it, so the relay
 * can continue it later.
 */
export async function enqueue(
  tx: Tx,
  target: PublishTarget,
  env: Envelope,
  headers: Record<string, string> = {},
): Promise<void> {
  await tx
    .insertInto('outbox')
    .values({
      exchange: target.exchange,
      routing_key: target.routingKey,
      headers: JSON.stringify({ ...headers, ...traceHeaders() }),
      envelope: JSON.stringify(env),
    })
    .execute();
}
