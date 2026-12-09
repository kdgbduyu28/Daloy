import type { Tx } from '../db/client.js';

/**
 * Queue a delivery to be sent again at once, keeping its attempt history. Refused while the
 * subscription is disabled (it would only fail again, or reach an endpoint the brand turned off).
 */
export async function resendDelivery(tx: Tx, deliveryId: number): Promise<'queued' | 'not_found' | 'subscription_disabled'> {
  const d = await tx
    .selectFrom('webhook_deliveries as d')
    .innerJoin('webhook_subscriptions as s', 's.id', 'd.subscription_id')
    .select(['d.id', 's.enabled'])
    .where('d.id', '=', deliveryId)
    .executeTakeFirst();
  if (!d) return 'not_found';
  if (!d.enabled) return 'subscription_disabled';
  await tx.updateTable('webhook_deliveries').set({ status: 'pending', next_attempt_at: new Date(), lease_until: null }).where('id', '=', deliveryId).execute();
  return 'queued';
}
