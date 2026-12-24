import type { Tx } from '../db/client.js';
import { CARRIER } from '../workflows/contract.js';

/** Timeline entries a brand sees (client portal and /v1). Everything else is Daloy's internals. */
export const CLIENT_TIMELINE = new Set([
  'received',
  'hold',
  'held',
  'running',
  'wms_accepted',
  'packed',
  'labelled',
  'shipped',
  'fulfilled',
  'tracking',
  'cancel_requested',
  'cancelled',
  'return_expected',
  'completed',
  'backorder',
]);

export interface ClientOrderLine {
  sku: string;
  title?: string;
  qty: number;
  unitPriceMinor: number;
}

export interface ClientOrderSummary {
  id: string;
  reference: string;
  channel: string;
  status: string;
  totalMinor: number;
  currency: string;
  placedAt: string;
  receivedAt: string;
  updatedAt: string;
}

export interface ClientOrder extends ClientOrderSummary {
  lines: ClientOrderLine[];
  shipTo: Record<string, unknown>;
  /** Present only when the order was created with them. */
  shippingFeeMinor?: number;
  otherFeesMinor?: number;
  discountMinor?: number;
  paymentMethod?: string;
  codAmountMinor?: number;
  deliveryNotes?: string;
  shipments: { shipment: number; carrier: string; trackingNumber: string; status: string; events: unknown[] }[];
  timeline: { at: string; kind: string; message: string }[];
}

type OrderRow = {
  id: string;
  channel_order_number: string;
  channel: string;
  status: string;
  total_minor: number;
  currency: string;
  placed_at: Date | string;
  received_at: Date | string;
  updated_at: Date | string;
};

const iso = (d: Date | string) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

export function toSummary(o: OrderRow): ClientOrderSummary {
  return {
    id: o.id,
    reference: o.channel_order_number,
    channel: o.channel,
    status: o.status,
    totalMinor: Number(o.total_minor),
    currency: o.currency,
    placedAt: iso(o.placed_at),
    receivedAt: iso(o.received_at),
    updatedAt: iso(o.updated_at),
  };
}

type PaymentRow = {
  shipping_fee_minor: number | null;
  other_fees_minor: number | null;
  discount_minor: number | null;
  payment_method: string | null;
  cod_amount_minor: number | null;
  delivery_notes: string | null;
};

/** The optional money and delivery fields, leaving out those the order does not have. */
export function paymentFields(o: PaymentRow) {
  return {
    ...(o.shipping_fee_minor === null ? {} : { shippingFeeMinor: o.shipping_fee_minor }),
    ...(o.other_fees_minor === null ? {} : { otherFeesMinor: o.other_fees_minor }),
    ...(o.discount_minor === null ? {} : { discountMinor: o.discount_minor }),
    ...(o.payment_method === null ? {} : { paymentMethod: o.payment_method }),
    ...(o.cod_amount_minor === null ? {} : { codAmountMinor: o.cod_amount_minor }),
    ...(o.delivery_notes === null ? {} : { deliveryNotes: o.delivery_notes }),
  };
}

/**
 * One order as its brand sees it: no workflow steps, messages, run state or hold reasons. Runs in
 * the caller's (RLS-scoped) transaction, so another tenant's order is simply not found.
 */
export async function clientOrderView(tx: Tx, orderId: string): Promise<ClientOrder | null> {
  const o = await tx.selectFrom('orders').selectAll().where('id', '=', orderId).executeTakeFirst();
  if (!o) return null;
  const tracking = await tx
    .selectFrom('tracking')
    .select(['shipment', 'tracking_number', 'status', 'events'])
    .where('order_id', '=', o.id)
    .orderBy('shipment')
    .execute();
  const timeline = await tx.selectFrom('order_timeline').select(['at', 'kind', 'message']).where('order_id', '=', o.id).orderBy('id').execute();
  const lines = (o.lines as { channelSku: string; title?: string; qty: number; unitPriceMinor: number }[]).map((l) => ({
    sku: l.channelSku,
    ...(l.title ? { title: l.title } : {}),
    qty: l.qty,
    unitPriceMinor: l.unitPriceMinor,
  }));
  return {
    ...toSummary(o),
    lines,
    shipTo: o.ship_to as Record<string, unknown>,
    ...paymentFields(o),
    shipments: tracking.map((t) => ({ shipment: t.shipment, carrier: CARRIER, trackingNumber: t.tracking_number, status: t.status, events: t.events })),
    timeline: timeline.filter((t) => CLIENT_TIMELINE.has(t.kind)).map((t) => ({ at: iso(t.at), kind: t.kind, message: t.message })),
  };
}
