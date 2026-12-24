import { sql } from 'kysely';
import type { Tx } from '../db/client.js';
import { enqueue } from '../messaging/outbox.js';
import { newEnvelope } from '../messaging/envelope.js';
import type { TopologyNames } from '../messaging/topology.js';
import { eventRoutingKey } from '../workflows/contract.js';
import { newFulfillmentContext } from '../workflows/fulfillment.js';
import { orderTotalMinor, type CanonicalOrder } from './canonical.js';
import { addTimeline } from './timeline.js';
import { publishEvent } from '../events/publish.js';

/**
 * Store a canonical order and start its fulfillment run, in the caller's transaction.
 * Idempotent: the same channel order again returns the existing ids and starts nothing.
 */
export async function receiveOrder(
  tx: Tx,
  names: TopologyNames,
  tenantId: string,
  order: CanonicalOrder,
  opts: { cancelled?: boolean } = {},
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
      total_minor: orderTotalMinor(order),
      shipping_fee_minor: order.shippingFeeMinor ?? null,
      other_fees_minor: order.otherFeesMinor ?? null,
      discount_minor: order.discountMinor ?? null,
      payment_method: order.paymentMethod ?? null,
      cod_amount_minor: order.codAmountMinor ?? null,
      delivery_notes: order.deliveryNotes ?? null,
      placed_at: order.placedAt,
      ship_by: sql<Date>`now() + (select ship_within_hours from tenants where id = ${tenantId}) * interval '1 hour'`,
      ...(opts.cancelled ? { status: 'cancelled' as const } : {}),
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'channel', 'channel_order_id']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!inserted) return existing();

  const tenant = await tx.selectFrom('tenants').select('wms_client_code').where('id', '=', tenantId).executeTakeFirstOrThrow();
  const ctx = newFulfillmentContext({ orderId: inserted.id, tenantId, clientCode: tenant.wms_client_code, order });
  const run = await tx
    .insertInto('workflow_runs')
    .values({
      tenant_id: tenantId,
      type: 'fulfillment',
      subject_id: inserted.id,
      context: JSON.stringify(opts.cancelled ? { ...ctx, cancel: { source: 'channel' } } : ctx),
      current_step: 'validate',
      // Cancelled before Daloy saw it (webhooks out of order): record it, start nothing.
      ...(opts.cancelled ? { state: 'cancelled' as const, finished_at: new Date() } : {}),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await addTimeline(tx, {
    tenantId,
    orderId: inserted.id,
    kind: 'received',
    message: `Order ${order.channelOrderNumber} received from ${order.channel}`,
    detail: { lines: order.lines.length },
  });
  await publishEvent(tx, names, {
    type: 'order.received',
    tenantId,
    subjectId: inserted.id,
    data: { orderId: inserted.id, reference: order.channelOrderNumber, channel: order.channel, status: opts.cancelled ? 'cancelled' : 'received' },
  });
  if (opts.cancelled) {
    await addTimeline(tx, { tenantId, orderId: inserted.id, kind: 'cancelled', message: `Cancelled in ${order.channel} before fulfilment started` });
    await publishEvent(tx, names, { type: 'order.cancelled', tenantId, subjectId: inserted.id, data: { orderId: inserted.id, reference: order.channelOrderNumber } });
    return { orderId: inserted.id, runId: run.id, created: true };
  }
  await enqueue(
    tx,
    { exchange: names.events, routingKey: eventRoutingKey('workflow.advance', tenantId) },
    newEnvelope('workflow.advance', { runId: run.id }, { correlationId: inserted.id, tenantId }),
  );
  return { orderId: inserted.id, runId: run.id, created: true };
}
