import type { Tx } from '../db/client.js';
import { newEnvelope } from '../messaging/envelope.js';
import { enqueue } from '../messaging/outbox.js';
import type { TopologyNames } from '../messaging/topology.js';
import { eventRoutingKey } from '../workflows/contract.js';

/** Business events brands can subscribe to (spec §5.2, §8.3). Failures stay internal. */
export const PUBLIC_EVENTS = ['order.received', 'order.shipped', 'order.cancelled', 'tracking.updated', 'inventory.changed'] as const;
export type PublicEvent = (typeof PUBLIC_EVENTS)[number];

export interface PublicEventData {
  'order.received': { orderId: string; reference: string; channel: string; status: string };
  'order.shipped': { orderId: string; reference: string; shipment: number; trackingNumber: string | null; carrier: 'bilis'; partial: boolean };
  'order.cancelled': { orderId: string; reference: string };
  'tracking.updated': { orderId: string; reference: string; shipment: number; trackingNumber: string; status: string };
  'inventory.changed': { sku: string; onHand: number; available: number };
}

/**
 * Record a business event and publish it, in the caller's transaction (so it exists exactly when
 * the change that caused it commits). The api_events row is what /v1/events and webhook
 * deliveries read; the broker message drives the fan-out. Returns the event id.
 */
export async function publishEvent<T extends PublicEvent>(
  tx: Tx,
  names: TopologyNames,
  e: { type: T; tenantId: string; subjectId?: string; data: PublicEventData[T] },
): Promise<string> {
  const env = newEnvelope(e.type, e.data, { tenantId: e.tenantId, ...(e.subjectId ? { correlationId: e.subjectId } : {}) });
  await tx
    .insertInto('api_events')
    .values({ id: env.messageId, tenant_id: e.tenantId, type: e.type, subject_id: e.subjectId ?? null, data: JSON.stringify(e.data) })
    .execute();
  await enqueue(tx, { exchange: names.events, routingKey: eventRoutingKey(e.type, e.tenantId) }, env);
  return env.messageId;
}
