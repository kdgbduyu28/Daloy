import type { Tx } from '../db/client.js';
import { enqueue } from '../messaging/outbox.js';
import { newEnvelope } from '../messaging/envelope.js';
import type { TopologyNames } from '../messaging/topology.js';
import { eventRoutingKey } from '../workflows/contract.js';
import { newFulfillmentContext } from '../workflows/fulfillment.js';
import type { CanonicalOrder } from './canonical.js';
import { addTimeline } from './timeline.js';

/**
 * Store a canonical order and start its fulfillment run, in the caller's transaction.
 * Idempotent: the same channel order again returns the existing ids and starts nothing.
 */
export async function receiveOrder(
  tx: Tx,
  names: TopologyNames,
  tenantId: string,
  order: CanonicalOrder,
): Promise<{ orderId: string; runId: string; created: boolean }> {
  const existing = async () => {
    const o = await tx
      .selectFrom('orders')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('channel', '=', order.channel)
      .where('channel_order_id', '=', order.channelOrderId)
      .executeTakeFirstOrThrow();
    const r = await tx.selectFrom('workflow_runs').select('id').where('type', '=', 'fulfillment').where('subject_id', '=', o.id).executeTakeFirstOrThrow();
    return { orderId: o.id, runId: r.id, created: false };
  };

  const inserted = await tx
    .insertInto('orders')
    .values({
      tenant_id: tenantId,
      channel: order.channel,
      channel_order_id: order.channelOrderId,
      channel_order_number: order.channelOrderNumber,
      customer: JSON.stringify(order.customer),
      ship_to: JSON.stringify(order.shipTo),
      lines: JSON.stringify(order.lines),
      currency: order.currency,
      total_minor: order.lines.reduce((s, l) => s + l.qty * l.unitPriceMinor, 0),
      placed_at: order.placedAt,
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'channel', 'channel_order_id']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!inserted) return existing();

  const tenant = await tx.selectFrom('tenants').select('wms_client_code').where('id', '=', tenantId).executeTakeFirstOrThrow();
  const ctx = newFulfillmentContext({ orderId: inserted.id, tenantId, clientCode: tenant.wms_client_code, order });
  const run = await tx
    .insertInto('workflow_runs')
    .values({ tenant_id: tenantId, type: 'fulfillment', subject_id: inserted.id, context: JSON.stringify(ctx), current_step: 'validate' })
    .returning('id')
    .executeTakeFirstOrThrow();
  await addTimeline(tx, {
    tenantId,
    orderId: inserted.id,
    kind: 'received',
    message: `Order ${order.channelOrderNumber} received from ${order.channel}`,
    detail: { lines: order.lines.length },
  });
  await enqueue(
    tx,
    { exchange: names.events, routingKey: eventRoutingKey('workflow.advance', tenantId) },
    newEnvelope('workflow.advance', { runId: run.id }, { correlationId: inserted.id, tenantId }),
  );
  return { orderId: inserted.id, runId: run.id, created: true };
}
