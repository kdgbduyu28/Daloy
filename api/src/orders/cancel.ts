import type { Tx } from '../db/client.js';
import { newEnvelope } from '../messaging/envelope.js';
import type { TopologyNames } from '../messaging/topology.js';
import { handleWorkflowEvent } from '../workflows/engine.js';
import { fulfillment, type FulfillmentCtx } from '../workflows/fulfillment.js';
import { addTimeline } from './timeline.js';

export type CancelResult =
  | { outcome: 'not_found' }
  | { outcome: 'already_shipped' }
  /** `requested` is false when the order was already cancelled or being cancelled. */
  | { outcome: 'cancelled' | 'cancelling'; requested: boolean };

/**
 * Cancel an order for its brand and say at once whether that is possible, in the caller's
 * (system-scoped) transaction.
 *
 * The run row stays locked from the check to the commit, and the orchestrator takes the same lock
 * for every event, so the order cannot ship in Daloy in between. 'cancelling' is still not a
 * promise: the warehouse may have shipped the parcel and its webhook be on the way. Then its answer
 * to the cancel decides, and the order ends as return_expected.
 */
export async function cancelOrder(tx: Tx, names: TopologyNames, a: { tenantId: string; orderId: string; reason?: string }): Promise<CancelResult> {
  const lockRun = () =>
    tx
      .selectFrom('workflow_runs')
      .select(['state', 'context'])
      .where('type', '=', 'fulfillment')
      .where('subject_id', '=', a.orderId)
      .where('tenant_id', '=', a.tenantId)
      .forUpdate()
      .executeTakeFirst();
  const run = await lockRun();
  if (!run) return { outcome: 'not_found' };
  if (run.state === 'cancelled') return { outcome: 'cancelled', requested: false };
  const ctx = run.context as unknown as FulfillmentCtx;
  // Any parcel, not only the current one: "cancelled" would be untrue for a brand if part shipped.
  if (run.state === 'completed' || ctx.returnExpected || ctx.shipments.some((s) => s.shippedAt)) return { outcome: 'already_shipped' };
  if (run.state === 'cancelling') return { outcome: 'cancelling', requested: false };

  await addTimeline(tx, { tenantId: a.tenantId, orderId: a.orderId, kind: 'cancel_requested', message: 'Cancellation requested through the API' });
  await handleWorkflowEvent(
    tx,
    { names },
    fulfillment,
    newEnvelope('order.cancel_requested', { orderId: a.orderId, source: 'api', reason: a.reason }, { correlationId: a.orderId, tenantId: a.tenantId }),
  );
  const after = await lockRun();
  return { outcome: after?.state === 'cancelled' ? 'cancelled' : 'cancelling', requested: true };
}
