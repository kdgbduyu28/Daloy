import type { Tx } from '../db/client.js';
import type { Envelope } from '../messaging/envelope.js';
import { PermanentError } from '../messaging/errors.js';

/**
 * One delivery row per enabled subscription of the event's tenant that wants this event type.
 * Idempotent: a redelivered event finds its rows already there (unique subscription + event).
 */
export async function fanOut(tx: Tx, env: Envelope): Promise<number> {
  if (!env.tenantId) throw new PermanentError(`${env.type}: event has no tenant`);
  const subs = await tx
    .selectFrom('webhook_subscriptions')
    .select('id')
    .where('tenant_id', '=', env.tenantId)
    .where('enabled', '=', true)
    .where((eb) => eb.or([eb(eb.val(env.type), '=', eb.fn.any('events')), eb(eb.val('*'), '=', eb.fn.any('events'))]))
    .execute();
  if (subs.length === 0) return 0;
  const rows = await tx
    .insertInto('webhook_deliveries')
    .values(subs.map((s) => ({ tenant_id: env.tenantId!, subscription_id: s.id, event_id: env.messageId, next_attempt_at: new Date() })))
    .onConflict((oc) => oc.columns(['subscription_id', 'event_id']).doNothing())
    .returning('id')
    .execute();
  return rows.length;
}
