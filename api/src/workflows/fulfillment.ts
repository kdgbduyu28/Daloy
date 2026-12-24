import { publishEvent } from '../events/publish.js';
import { raiseAlert } from '../alerts/alerts.js';
import type { OrderStatus, RunState } from '../db/schema.js';
import { consume, release, reserve } from '../inventory/ledger.js';
import type { CanonicalOrder, ShipTo } from '../orders/canonical.js';
import { CARRIER, type EventPayloads, type Packed, type WarehouseLine } from './contract.js';
import type { Exec, StepResult, WorkflowDef } from './engine.js';

export interface FulfillmentLine {
  channelSku: string;
  title?: string;
  qty: number;
  unitPriceMinor?: number;
  warehouseSku?: string;
}

export interface Shipment {
  n: number;
  lines: WarehouseLine[];
  wmsOrderId?: string;
  packed?: Packed;
  /** This parcel's share of the cash on delivery. */
  codAmountMinor?: number;
  label?: { trackingNumber: string; labelUrl: string; service: string; amountMinor: number };
  shippedAt?: string;
  fulfilledAt?: string;
  voided?: boolean;
  cancelledAtWms?: boolean;
}

export interface FulfillmentCtx {
  orderId: string;
  tenantId: string;
  clientCode: string | null;
  channel: CanonicalOrder['channel'];
  channelOrderId: string;
  channelOrderNumber: string;
  shipTo: ShipTo;
  lines: FulfillmentLine[];
  codAmountMinor?: number;
  deliveryNotes?: string;
  reserved: boolean;
  shipments: Shipment[];
  returnExpected?: boolean;
  cancel?: { source: string; reason?: string };
  $comp?: boolean;
}

export function newFulfillmentContext(a: { orderId: string; tenantId: string; clientCode: string | null; order: CanonicalOrder }): FulfillmentCtx {
  return {
    orderId: a.orderId,
    tenantId: a.tenantId,
    clientCode: a.clientCode,
    channel: a.order.channel,
    channelOrderId: a.order.channelOrderId,
    channelOrderNumber: a.order.channelOrderNumber,
    shipTo: a.order.shipTo,
    lines: a.order.lines.map((l) => ({ channelSku: l.channelSku, title: l.title, qty: l.qty, unitPriceMinor: l.unitPriceMinor })),
    codAmountMinor: a.order.codAmountMinor,
    deliveryNotes: a.order.deliveryNotes,
    reserved: false,
    shipments: [],
  };
}

type X = Exec<FulfillmentCtx>;
const current = (c: FulfillmentCtx): Shipment => c.shipments.at(-1)!;
const done = (goto?: string | null): StepResult => (goto === undefined ? { kind: 'done' } : { kind: 'done', goto });
const hold = (reason: string): StepResult => ({ kind: 'hold', reason });
const ev = <K extends keyof EventPayloads>(p: Record<string, unknown>) => p as unknown as EventPayloads[K];

/**
 * The cash to collect with the current parcel. When units are backordered, the parcel takes the
 * share of what is still owed that its goods are worth, and the last parcel takes the rest: the
 * buyer never pays for units that have not arrived, and the shares always add up to the amount.
 */
function codShare(c: FulfillmentCtx): number {
  const s = current(c);
  const left = (c.codAmountMinor ?? 0) - c.shipments.slice(0, -1).reduce((sum, x) => sum + (x.codAmountMinor ?? 0), 0);
  const rest = s.packed?.backordered ?? [];
  if (!s.packed || rest.length === 0) return left;
  const price = (sku: string) => {
    const same = c.lines.filter((l) => l.warehouseSku === sku);
    const units = same.reduce((n, l) => n + l.qty, 0);
    return units ? same.reduce((n, l) => n + l.qty * (l.unitPriceMinor ?? 0), 0) / units : 0;
  };
  const value = (lines: WarehouseLine[]) => lines.reduce((n, l) => n + l.qty * price(l.sku), 0);
  const here = value(s.packed.lines);
  const all = here + value(rest);
  return all > 0 ? Math.round((left * here) / all) : left;
}

const ADDRESS_RULES: [keyof ShipTo, (v: string) => boolean, string][] = [
  ['line1', (v) => v.trim().length >= 3, 'street address is missing'],
  ['city', (v) => v.trim().length >= 2, 'city is missing'],
  ['postalCode', (v) => /^\d{4}$/.test(v.trim()), 'postal code must be 4 digits'],
];

async function setOrder(x: X, patch: { status?: OrderStatus; hold_reason?: string | null }) {
  await x.tx
    .updateTable('orders')
    .set({ ...patch, updated_at: x.now })
    .where('id', '=', x.ctx.orderId)
    .execute();
}

function statusFor(state: RunState, c: FulfillmentCtx): OrderStatus {
  switch (state) {
    case 'running':
      return c.shipments.some((s) => s.shippedAt) ? 'partially_shipped' : c.shipments.some((s) => s.wmsOrderId) ? 'processing' : 'received';
    case 'held':
      return 'on_hold';
    case 'cancelling':
      return 'cancelling';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
      return 'needs_attention';
    case 'completed':
      return c.returnExpected ? 'return_expected' : 'shipped';
  }
}

const toChannelLines = (c: FulfillmentCtx, lines: WarehouseLine[]) =>
  lines.map((l) => ({ channelSku: c.lines.find((x) => x.warehouseSku === l.sku)?.channelSku ?? l.sku, qty: l.qty }));

export const fulfillment: WorkflowDef<FulfillmentCtx> = {
  type: 'fulfillment',

  cancellable: (c) => !c.shipments.at(-1)?.shippedAt,

  isStale: (c, p) => typeof p.shipment === 'number' && c.shipments.length > 0 && p.shipment !== current(c).n,

  async onState(x, state) {
    const run = x.run;
    await setOrder(x, { status: statusFor(state, x.ctx), hold_reason: state === 'held' || state === 'failed' ? run.hold_reason : null });
    const msg: Partial<Record<RunState, string>> = {
      held: `On hold: ${run.hold_reason}`,
      running: 'Processing',
      cancelling: 'Cancelling: undoing completed steps',
      cancelled: 'Cancelled',
      failed: `Needs attention: ${run.hold_reason}`,
      completed: x.ctx.returnExpected ? 'Shipped before the cancellation could stop it: return expected' : 'Shipped and fulfilled',
    };
    if (msg[state]) await x.note(state, msg[state], { holdReason: run.hold_reason });
    if (state === 'cancelled') {
      await publishEvent(x.tx, x.names, { type: 'order.cancelled', tenantId: x.ctx.tenantId, subjectId: x.ctx.orderId, data: { orderId: x.ctx.orderId, reference: x.ctx.channelOrderNumber } });
    }
    if (state === 'failed') {
      await raiseAlert(x.tx, {
        tenantId: x.ctx.tenantId,
        severity: 'warning',
        kind: 'order_needs_attention',
        message: `Order ${x.ctx.channelOrderNumber} needs attention: ${run.hold_reason}`,
        detail: { orderId: x.ctx.orderId },
      });
    }
  },

  async onCancelAfterCompletion(x) {
    x.ctx.returnExpected = true;
    if (x.run.state === 'completed') await setOrder(x, { status: 'return_expected' });
    await x.note('return_expected', 'Cancelled after the parcel shipped: return expected');
  },

  async onLateAnswer(x, type, p) {
    const c = x.ctx;
    const s = c.shipments.find((sh) => sh.n === p.shipment);
    if (!s) return null;
    const cancelled = x.run.state === 'cancelled';
    if (type === 'wms.accepted' && !s.wmsOrderId) {
      s.wmsOrderId = ev<'wms.accepted'>(p).wmsOrderId;
      if (!cancelled) return [];
      await x.note('compensated', 'The warehouse accepted the order after it was cancelled: cancelling it there too');
      return [{ type: 'wms.cancel', payload: { shipment: s.n, wmsOrderId: s.wmsOrderId } }];
    }
    if (type === 'carrier.labelled' && !s.label) {
      s.label = ev<'carrier.labelled'>(p);
      if (!cancelled) return [];
      await x.note('compensated', 'A label was bought after the order was cancelled: voiding it');
      return [{ type: 'carrier.void', payload: { shipment: s.n, trackingNumber: s.label.trackingNumber } }];
    }
    return null;
  },

  steps: [
    {
      name: 'validate',
      async local(x) {
        const c = x.ctx;
        const bad = ADDRESS_RULES.filter(([k, ok]) => !ok(String(c.shipTo[k] ?? ''))).map(([, , why]) => why);
        if (bad.length) {
          await x.note('hold', `Address problem: ${bad.join('; ')}`);
          return hold('invalid_address');
        }
        // /v1 orders name warehouse SKUs directly (checked against stock when they were posted).
        if (c.channel === 'api') {
          for (const l of c.lines) l.warehouseSku = l.channelSku;
          return c.clientCode ? done() : hold('no_wms_client_code');
        }
        const maps = await x.tx
          .selectFrom('sku_mappings')
          .select(['channel', 'channel_sku', 'warehouse_sku'])
          .where('tenant_id', '=', c.tenantId)
          .where('channel', 'in', [c.channel, '*'])
          .where('channel_sku', 'in', c.lines.map((l) => l.channelSku))
          .execute();
        const unmapped: string[] = [];
        for (const l of c.lines) {
          const m = maps.find((x) => x.channel_sku === l.channelSku && x.channel === c.channel) ?? maps.find((x) => x.channel_sku === l.channelSku);
          if (m) l.warehouseSku = m.warehouse_sku;
          else unmapped.push(l.channelSku);
        }
        if (unmapped.length) {
          await x.note('hold', `No warehouse SKU for ${unmapped.join(', ')}`, { unmapped });
          return hold('unmapped_sku');
        }
        if (!c.clientCode) return hold('no_wms_client_code');
        return done();
      },
    },
    {
      name: 'reserve',
      async local(x) {
        const c = x.ctx;
        const r = await reserve(x.tx, c.tenantId, c.orderId, c.lines.map((l) => ({ warehouseSku: l.warehouseSku!, qty: l.qty })));
        if (!r.ok) {
          await x.note('hold', `Not enough stock for ${r.short.join(', ')}`, { short: r.short });
          return hold('insufficient_stock');
        }
        c.reserved = true;
        if (c.shipments.length === 0) {
          const merged = new Map<string, number>();
          for (const l of c.lines) merged.set(l.warehouseSku!, (merged.get(l.warehouseSku!) ?? 0) + l.qty);
          c.shipments.push({ n: 1, lines: [...merged].map(([sku, qty]) => ({ sku, qty })) });
        }
        return done();
      },
    },
    {
      name: 'submit',
      timeoutMs: 5 * 60_000,
      command: (x) => {
        const c = x.ctx;
        const s = current(c);
        return {
          type: 'wms.submit',
          payload: {
            orderId: c.orderId,
            shipment: s.n,
            clientCode: c.clientCode,
            externalRef: `${c.orderId}-${s.n}`,
            channelOrderNumber: c.channelOrderNumber,
            lines: s.lines,
            shipTo: c.shipTo,
          },
        };
      },
      on: {
        'wms.accepted': async (x, p) => {
          current(x.ctx).wmsOrderId = ev<'wms.accepted'>(p).wmsOrderId;
          // Also applied while cancelling, when the status must not go back to processing.
          await setOrder(x, { status: statusFor(x.run.state, x.ctx) });
          await x.note('wms_accepted', `Warehouse accepted shipment ${current(x.ctx).n}`);
          return done();
        },
        'wms.rejected': async (x, p) => {
          const e = ev<'wms.rejected'>(p);
          await x.note('hold', `Warehouse rejected the order: ${e.error}${e.skus?.length ? ` (${e.skus.join(', ')})` : ''}`, e);
          return hold(`wms_rejected:${e.error}`);
        },
      },
    },
    {
      name: 'pack',
      timeoutMs: 2 * 3600_000,
      on: {
        'wms.packed': async (x, p) => {
          const e = ev<'wms.packed'>(p);
          const s = current(x.ctx);
          s.packed = e.packed;
          if (x.ctx.codAmountMinor !== undefined) s.codAmountMinor = codShare(x.ctx);
          const partial = e.packed.backordered.length > 0;
          await x.note('packed', `Packed ${e.packed.weightGrams} g${partial ? '; some units backordered' : ''}`, { packed: e.packed });
          return done();
        },
      },
    },
    {
      name: 'label',
      command: (x) => {
        const c = x.ctx;
        const s = current(c);
        const pk = s.packed!;
        return {
          type: 'carrier.label',
          payload: {
            shipment: s.n,
            clientCode: c.clientCode,
            reference: `${c.orderId}-${s.n}`,
            parcel: { weightGrams: pk.weightGrams, ...pk.dims },
            shipTo: c.shipTo,
            ...(s.codAmountMinor ? { codAmountMinor: s.codAmountMinor } : {}),
            ...(c.deliveryNotes ? { deliveryNotes: c.deliveryNotes } : {}),
          },
        };
      },
      on: {
        'carrier.labelled': async (x, p) => {
          const e = ev<'carrier.labelled'>(p);
          current(x.ctx).label = e;
          await x.note('labelled', `Label ${e.trackingNumber} (${e.service})`, e);
          return done();
        },
        'carrier.label_failed': async (x, p) => {
          await x.note('hold', `Could not buy a label: ${ev<'carrier.label_failed'>(p).error}`);
          return hold('label_failed');
        },
      },
    },
    {
      name: 'attach',
      command: (x) => {
        const s = current(x.ctx);
        return { type: 'wms.label', payload: { shipment: s.n, wmsOrderId: s.wmsOrderId, trackingNumber: s.label!.trackingNumber, labelUrl: s.label!.labelUrl } };
      },
      on: { 'wms.labelled': () => done() },
    },
    {
      name: 'ship',
      timeoutMs: 2 * 3600_000,
      on: {
        'wms.shipped': async (x) => {
          const c = x.ctx;
          const s = current(c);
          s.shippedAt = x.now.toISOString();
          await consume(x.tx, c.tenantId, c.orderId, (s.packed?.lines ?? s.lines).map((l) => ({ warehouseSku: l.sku, qty: l.qty })));
          await x.note('shipped', `Shipment ${s.n} left the warehouse (${s.label?.trackingNumber ?? 'no tracking'})`);
          const partial = !!s.packed?.backordered.length;
          if (partial) await setOrder(x, { status: 'partially_shipped' });
          await publishEvent(x.tx, x.names, {
            type: 'order.shipped',
            tenantId: c.tenantId,
            subjectId: c.orderId,
            data: { orderId: c.orderId, reference: c.channelOrderNumber, shipment: s.n, trackingNumber: s.label?.trackingNumber ?? null, carrier: CARRIER, partial },
          });
          return done();
        },
      },
    },
    {
      name: 'fulfill',
      command: (x) => {
        const c = x.ctx;
        const s = current(c);
        return {
          type: 'channel.fulfill',
          payload: {
            shipment: s.n,
            channel: c.channel,
            channelOrderId: c.channelOrderId,
            channelOrderNumber: c.channelOrderNumber,
            trackingNumber: s.label?.trackingNumber,
            carrier: 'Bilis Express',
            lines: toChannelLines(c, s.packed?.lines ?? s.lines),
          },
        };
      },
      on: {
        'channel.fulfilled': async (x) => {
          const c = x.ctx;
          const s = current(c);
          s.fulfilledAt = x.now.toISOString();
          await x.note('fulfilled', `${c.channel} told about shipment ${s.n}`);
          const rest = s.packed?.backordered ?? [];
          if (rest.length === 0) return done(null);
          if (c.returnExpected) {
            // The cancellation was too late for this parcel, but not for the units still to come.
            const units = await release(x.tx, c.tenantId, c.orderId);
            await x.note('compensated', `Released ${units} backordered unit(s): the order was cancelled`);
            return done(null);
          }
          c.shipments.push({ n: s.n + 1, lines: rest });
          await x.note('backorder', `Sending the backordered units as shipment ${s.n + 1}`, { lines: rest });
          return done('submit');
        },
      },
    },
  ],

  compensations: [
    {
      name: 'wms_cancel',
      needed: (c) => !!c.shipments.at(-1)?.wmsOrderId && !c.shipments.at(-1)?.shippedAt,
      command: (x) => ({ type: 'wms.cancel', payload: { shipment: current(x.ctx).n, wmsOrderId: current(x.ctx).wmsOrderId } }),
      on: {
        'wms.cancelled': async (x) => {
          current(x.ctx).cancelledAtWms = true;
          await x.note('compensated', 'Warehouse order cancelled');
          return 'done' as const;
        },
        'wms.cancel_failed': async (x, p) => {
          const e = ev<'wms.cancel_failed'>(p);
          if (e.error === 'already_shipped') {
            x.ctx.returnExpected = true;
            await x.note('cancel_too_late', 'The parcel had already shipped: finishing the order, return expected');
            return 'abort' as const;
          }
          await x.note('compensated', `Warehouse could not cancel (${e.error}); continuing`);
          return 'done' as const;
        },
      },
    },
    {
      name: 'void_label',
      needed: (c) => !!c.shipments.at(-1)?.label && !c.shipments.at(-1)?.shippedAt,
      command: (x) => ({ type: 'carrier.void', payload: { shipment: current(x.ctx).n, trackingNumber: current(x.ctx).label!.trackingNumber } }),
      on: {
        'carrier.voided': async (x) => {
          current(x.ctx).voided = true;
          await x.note('compensated', 'Label voided');
          return 'done' as const;
        },
        'carrier.void_failed': async (x, p) => {
          await x.note('compensated', `Label could not be voided (${ev<'carrier.void_failed'>(p).error}); flag for refund`);
          return 'done' as const;
        },
      },
    },
    {
      name: 'release',
      needed: (c) => c.reserved,
      async local(x) {
        const units = await release(x.tx, x.ctx.tenantId, x.ctx.orderId);
        await x.note('compensated', `Released ${units} reserved unit(s)`);
      },
    },
    {
      name: 'notify_channel',
      // Whoever cancelled in the channel already knows; so does a brand cancelling its own API order.
      needed: (c) => c.cancel?.source !== 'channel' && !(c.cancel?.source === 'api' && c.channel === 'api'),
      command: (x) => ({
        type: 'channel.cancel',
        payload: { channel: x.ctx.channel, channelOrderId: x.ctx.channelOrderId, reason: x.ctx.cancel?.reason ?? 'cancelled by Pantalan' },
      }),
      on: {
        'channel.cancelled': async (x) => {
          await x.note('compensated', `${x.ctx.channel} told about the cancellation`);
          return 'done' as const;
        },
      },
    },
  ],
};
