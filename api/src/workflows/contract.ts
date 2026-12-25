// The messages between the orchestrator and the workers (Plan 4 implements the workers).
// Commands go to the commands exchange with routing key = type; workers answer with events on
// the events exchange with routing key `<type>.<tenantId>`. Every payload carries runId and,
// for shipment work, the shipment number it belongs to.

export const COMMANDS = ['wms.submit', 'wms.label', 'wms.cancel', 'carrier.label', 'carrier.void', 'channel.fulfill', 'channel.cancel'] as const;
export type CommandType = (typeof COMMANDS)[number];

export type EventType =
  | 'workflow.advance'
  | 'workflow.resume'
  | 'workflow.timeout'
  | 'order.cancel_requested'
  | 'wms.accepted'
  | 'wms.rejected'
  | 'wms.packed'
  | 'wms.labelled'
  | 'wms.shipped'
  | 'wms.cancelled'
  | 'wms.cancel_failed'
  | 'carrier.labelled'
  | 'carrier.label_failed'
  | 'carrier.voided'
  | 'carrier.void_failed'
  | 'channel.fulfilled'
  | 'channel.cancelled';

/** The one courier Daloy books with, as the public API and webhooks name it. */
export const CARRIER = 'bilis' as const;

export interface WarehouseLine {
  sku: string;
  qty: number;
}
export interface Parcel {
  weightGrams: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
}
export interface Packed {
  weightGrams: number;
  dims: { lengthCm: number; widthCm: number; heightCm: number };
  lines: WarehouseLine[];
  backordered: WarehouseLine[];
}

/** Payloads of the events the saga reacts to (besides runId and shipment). */
export interface EventPayloads {
  'wms.accepted': { wmsOrderId: string };
  'wms.rejected': { error: string; skus?: string[] };
  'wms.packed': { wmsOrderId: string; packed: Packed };
  'wms.labelled': { wmsOrderId: string };
  'wms.shipped': { wmsOrderId: string; trackingNumber: string };
  'wms.cancelled': { wmsOrderId: string };
  'wms.cancel_failed': { wmsOrderId: string; error: 'already_shipped' | string };
  'carrier.labelled': { trackingNumber: string; labelUrl: string; service: string; amountMinor: number };
  'carrier.label_failed': { error: string };
  'carrier.voided': { trackingNumber: string };
  'carrier.void_failed': { trackingNumber: string; error: string };
  'channel.fulfilled': { fulfillmentId?: string };
  'channel.cancelled': Record<string, never>;
}

export const eventRoutingKey = (type: string, tenantId: string | null) => `${type}.${tenantId ?? 'none'}`;
