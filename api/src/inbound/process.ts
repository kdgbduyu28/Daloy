import type { Tx } from '../db/client.js';
import { newEnvelope, type Envelope } from '../messaging/envelope.js';
import { PermanentError } from '../messaging/errors.js';
import { enqueue } from '../messaging/outbox.js';
import type { TopologyNames } from '../messaging/topology.js';
import type { CanonicalOrder } from '../orders/canonical.js';
import { receiveOrder } from '../orders/intake.js';
import { publishEvent } from '../events/publish.js';
import { addTimeline } from '../orders/timeline.js';
import { eventRoutingKey, type EventType } from '../workflows/contract.js';
import { savedRules } from './fields.js';
import { fromSariPurchaseOrder, fromShopifyRest, type ShopifyRestOrder } from './mapping.js';

export interface InboundDeps {
  names: TopologyNames;
}

/** Order statuses where another cancel request changes nothing. */
const CANCEL_DONE = ['cancelling', 'cancelled', 'return_expected'];

/** Receive the order (idempotent) and, when the channel says it was cancelled, ask to cancel it. */
export async function receiveFromChannel(tx: Tx, names: TopologyNames, tenantId: string, order: CanonicalOrder, cancelled: boolean): Promise<string> {
  const existing = await tx
    .selectFrom('orders')
    .select(['id', 'status'])
    .where('tenant_id', '=', tenantId)
    .where('channel', '=', order.channel)
    .where('channel_order_id', '=', order.channelOrderId)
    .executeTakeFirst();
  // Cancelled before we saw it (a late or missing create): keep it as cancelled, so a create
  // arriving afterwards finds it and starts nothing.
  if (cancelled && !existing) {
    await receiveOrder(tx, names, tenantId, order, { cancelled: true });
    return 'received already cancelled';
  }
  const { orderId, created } = existing ? { orderId: existing.id, created: false } : await receiveOrder(tx, names, tenantId, order);
  if (!cancelled) return created ? 'received' : 'duplicate order';
  if (existing && CANCEL_DONE.includes(existing.status)) return 'cancel already requested';
  await enqueue(
    tx,
    { exchange: names.events, routingKey: eventRoutingKey('order.cancel_requested', tenantId) },
    newEnvelope('order.cancel_requested', { orderId, source: 'channel' }, { correlationId: orderId, tenantId }),
  );
  await addTimeline(tx, { tenantId, orderId, kind: 'cancel_requested', message: `${order.channel} says the order was cancelled` });
  return 'cancel requested';
}

/** `<orderId>-<shipment>`: how Daloy names its WMS orders and courier shipments. */
function parseRef(ref: unknown): { orderId: string; shipment: number } | null {
  const m = typeof ref === 'string' ? /^([0-9a-f-]{36})-(\d+)$/i.exec(ref) : null;
  return m ? { orderId: m[1]!, shipment: Number(m[2]) } : null;
}

async function runFor(tx: Tx, orderId: string) {
  return tx.selectFrom('workflow_runs').select(['id', 'tenant_id']).where('type', '=', 'fulfillment').where('subject_id', '=', orderId).executeTakeFirst();
}

async function toOrchestrator(tx: Tx, names: TopologyNames, run: { id: string; tenant_id: string }, orderId: string, type: EventType, payload: Record<string, unknown>) {
  await enqueue(
    tx,
    { exchange: names.events, routingKey: eventRoutingKey(type, run.tenant_id) },
    newEnvelope(type, { runId: run.id, ...payload }, { correlationId: orderId, tenantId: run.tenant_id }),
  );
}

const TRACKING_ORDER = ['label_created', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'voided'];

function parseJson<T>(body: string): T {
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new PermanentError('webhook body is not JSON');
  }
}

export async function processInbound(tx: Tx, deps: InboundDeps, env: Envelope<Record<string, unknown>>): Promise<void> {
  const id = Number(env.payload.inboundId);
  const m = await tx.selectFrom('inbound_messages').selectAll().where('id', '=', id).executeTakeFirst();
  if (!m) throw new PermanentError(`inbound message ${env.payload.inboundId} not found`);
  if (m.processed_at) return;
  const names = deps.names;
  let outcome: string;

  switch (m.system) {
    case 'shopify': {
      if (!m.tenant_id) throw new PermanentError('Shopify connection has no tenant');
      if (m.topic !== 'orders/create' && m.topic !== 'orders/cancelled') {
        outcome = `ignored topic ${m.topic}`;
        break;
      }
      const o = parseJson<ShopifyRestOrder>(m.body);
      const conn = await tx.selectFrom('connections').select('config').where('id', '=', m.connection_id).executeTakeFirstOrThrow();
      outcome = await receiveFromChannel(tx, names, m.tenant_id, fromShopifyRest(o, savedRules('shopify', conn.config)), m.topic === 'orders/cancelled' || !!o.cancelled_at);
      break;
    }
    case 'retailer': {
      if (!m.tenant_id) throw new PermanentError('Sari Retail connection has no tenant');
      const conn = await tx.selectFrom('connections').select('config').where('id', '=', m.connection_id).executeTakeFirstOrThrow();
      outcome = await receiveFromChannel(tx, names, m.tenant_id, await fromSariPurchaseOrder(m.body, conn.config.xslt || undefined), false);
      break;
    }
    case 'wms': {
      const b = parseJson<{ event: string; orderId: string; externalRef: string; data?: { packed?: unknown; trackingNumber?: string } }>(m.body);
      const ref = parseRef(b.externalRef);
      const run = ref && (await runFor(tx, ref.orderId));
      if (!ref || !run) {
        outcome = `ignored: no Daloy order for ${b.externalRef}`;
        break;
      }
      if (b.event === 'order.packed') {
        await toOrchestrator(tx, names, run, ref.orderId, 'wms.packed', { shipment: ref.shipment, wmsOrderId: b.orderId, packed: b.data?.packed });
      } else if (b.event === 'order.shipped') {
        await toOrchestrator(tx, names, run, ref.orderId, 'wms.shipped', { shipment: ref.shipment, wmsOrderId: b.orderId, trackingNumber: b.data?.trackingNumber });
      } else {
        outcome = `ignored event ${b.event}`;
        break;
      }
      outcome = `sent ${b.event}`;
      break;
    }
    case 'carrier': {
      const b = parseJson<{ trackingNumber: string; reference: string; status: string; events?: { status: string; at: string }[] }>(m.body);
      const ref = parseRef(b.reference);
      const order = ref && (await tx.selectFrom('orders').select(['id', 'tenant_id', 'channel_order_number']).where('id', '=', ref.orderId).executeTakeFirst());
      if (!ref || !order) {
        outcome = `ignored: no Daloy order for ${b.reference}`;
        break;
      }
      const prev = await tx.selectFrom('tracking').select('status').where('tracking_number', '=', b.trackingNumber).forUpdate().executeTakeFirst();
      // Steps arrive late, twice or out of order: never move a parcel backwards.
      if (prev && TRACKING_ORDER.indexOf(prev.status) >= TRACKING_ORDER.indexOf(b.status)) {
        outcome = `stale tracking ${b.status} (have ${prev.status})`;
        break;
      }
      await tx
        .insertInto('tracking')
        .values({ tracking_number: b.trackingNumber, tenant_id: order.tenant_id, order_id: order.id, shipment: ref.shipment, status: b.status, events: JSON.stringify(b.events ?? []), updated_at: new Date() })
        .onConflict((oc) => oc.column('tracking_number').doUpdateSet({ status: b.status, events: JSON.stringify(b.events ?? []), updated_at: new Date() }))
        .execute();
      await addTimeline(tx, { tenantId: order.tenant_id, orderId: order.id, kind: 'tracking', message: `Parcel ${b.trackingNumber}: ${b.status.replaceAll('_', ' ')}` });
      await publishEvent(tx, deps.names, {
        type: 'tracking.updated',
        tenantId: order.tenant_id,
        subjectId: order.id,
        data: { orderId: order.id, reference: order.channel_order_number, shipment: ref.shipment, trackingNumber: b.trackingNumber, status: b.status },
      });
      outcome = `tracking ${b.status}`;
      break;
    }
    default:
      throw new PermanentError(`no inbound handler for ${m.system}`);
  }
  await tx.updateTable('inbound_messages').set({ processed_at: new Date(), outcome }).where('id', '=', m.id).execute();
}
