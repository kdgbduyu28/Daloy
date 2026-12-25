import { findConnection, markHealth } from '../connections/store.js';
import { raiseAlert } from '../alerts/alerts.js';
import * as carrier from '../connectors/carrier.js';
import { PartnerRejectedError } from '../connectors/http.js';
import * as palengke from '../connectors/palengke.js';
import * as retailer from '../connectors/retailer.js';
import * as shopify from '../connectors/shopify.js';
import * as wms from '../connectors/wms.js';
import type { Tx } from '../db/client.js';
import { newEnvelope, type Envelope } from '../messaging/envelope.js';
import { PermanentError } from '../messaging/errors.js';
import { enqueue } from '../messaging/outbox.js';
import type { TopologyNames } from '../messaging/topology.js';
import type { ShipTo } from '../orders/canonical.js';
import { addTimeline } from '../orders/timeline.js';
import { eventRoutingKey, type CommandType, type EventType, type Parcel, type WarehouseLine } from '../workflows/contract.js';

export interface WorkerDeps {
  names: TopologyNames;
  secretsKey: string;
}

type P = Record<string, unknown>;
const str = (p: P, k: string) => {
  const v = p[k];
  if (typeof v !== 'string' || !v) throw new PermanentError(`command payload is missing ${k}`);
  return v;
};

/** Answer the orchestrator, in the worker's transaction. */
export async function reply(tx: Tx, names: TopologyNames, env: Envelope<P>, type: EventType, payload: P): Promise<void> {
  const p = env.payload;
  await enqueue(
    tx,
    { exchange: names.events, routingKey: eventRoutingKey(type, env.tenantId) },
    newEnvelope(type, { runId: p.runId, shipment: p.shipment, ...payload }, { correlationId: env.correlationId, tenantId: env.tenantId }),
  );
}

type Handler = (tx: Tx, d: WorkerDeps, env: Envelope<P>) => Promise<void>;

const tenantOf = (env: Envelope) => {
  if (!env.tenantId) throw new PermanentError(`${env.type} has no tenant`);
  return env.tenantId;
};

export const COMMAND_HANDLERS: Record<CommandType, Handler> = {
  async 'wms.submit'(tx, d, env) {
    const p = env.payload;
    const c = await findConnection(tx, d.secretsKey, 'wms', null);
    const r = await wms.submitOrder(c, {
      clientCode: str(p, 'clientCode'),
      externalRef: str(p, 'externalRef'),
      channelOrderNumber: str(p, 'channelOrderNumber'),
      lines: p.lines as WarehouseLine[],
      shipTo: p.shipTo as ShipTo,
    });
    await markHealth(tx, c.id, null);
    if (r.ok) await reply(tx, d.names, env, 'wms.accepted', { wmsOrderId: r.order.id });
    else await reply(tx, d.names, env, 'wms.rejected', { error: r.error, skus: r.skus });
  },

  async 'wms.label'(tx, d, env) {
    const p = env.payload;
    const c = await findConnection(tx, d.secretsKey, 'wms', null);
    const wmsOrderId = str(p, 'wmsOrderId');
    const r = await wms.attachLabel(c, wmsOrderId, { trackingNumber: str(p, 'trackingNumber'), labelUrl: str(p, 'labelUrl') });
    await markHealth(tx, c.id, null);
    // A cancelled WMS order cannot take a label: nothing to answer; the run is being cancelled.
    if (!r.ok) throw new PermanentError(`WMS order ${wmsOrderId} cannot take a label in status ${r.status}`);
    await reply(tx, d.names, env, 'wms.labelled', { wmsOrderId });
  },

  async 'wms.cancel'(tx, d, env) {
    const p = env.payload;
    const c = await findConnection(tx, d.secretsKey, 'wms', null);
    const wmsOrderId = str(p, 'wmsOrderId');
    const r = await wms.cancelOrder(c, wmsOrderId);
    await markHealth(tx, c.id, null);
    if (r.ok) await reply(tx, d.names, env, 'wms.cancelled', { wmsOrderId });
    else await reply(tx, d.names, env, 'wms.cancel_failed', { wmsOrderId, error: r.error });
  },

  async 'carrier.label'(tx, d, env) {
    const p = env.payload;
    const c = await findConnection(tx, d.secretsKey, 'carrier', null);
    const clientCode = str(p, 'clientCode');
    const parcel = p.parcel as Parcel;
    const shipTo = p.shipTo as ShipTo;
    const best = carrier.cheapest(await carrier.rates(c, clientCode, parcel, shipTo));
    if (!best) {
      await reply(tx, d.names, env, 'carrier.label_failed', { error: 'no_rates' });
      return;
    }
    const r = await carrier.buyLabel(c, {
      clientCode,
      service: best.service,
      parcel,
      shipTo,
      reference: str(p, 'reference'),
      ...(typeof p.codAmountMinor === 'number' ? { codAmountMinor: p.codAmountMinor } : {}),
      ...(typeof p.deliveryNotes === 'string' ? { deliveryNotes: p.deliveryNotes } : {}),
    });
    await markHealth(tx, c.id, null);
    if (!r.ok) {
      await reply(tx, d.names, env, 'carrier.label_failed', { error: r.error });
      return;
    }
    await reply(tx, d.names, env, 'carrier.labelled', { trackingNumber: r.label.trackingNumber, labelUrl: r.label.labelUrl, service: best.service, amountMinor: r.label.amountMinor });
  },

  async 'carrier.void'(tx, d, env) {
    const p = env.payload;
    const c = await findConnection(tx, d.secretsKey, 'carrier', null);
    const trackingNumber = str(p, 'trackingNumber');
    const r = await carrier.voidLabel(c, trackingNumber);
    await markHealth(tx, c.id, null);
    if (r.ok) await reply(tx, d.names, env, 'carrier.voided', { trackingNumber });
    else await reply(tx, d.names, env, 'carrier.void_failed', { trackingNumber, error: r.error });
  },

  async 'channel.fulfill'(tx, d, env) {
    const p = env.payload;
    const tenantId = tenantOf(env);
    const channel = str(p, 'channel');
    const tracking = str(p, 'trackingNumber');
    const lines = p.lines as { channelSku: string; qty: number }[];
    if (channel === 'api') {
      await reply(tx, d.names, env, 'channel.fulfilled', {});
      return;
    }
    const c = await findConnection(tx, d.secretsKey, channel as 'shopify' | 'palengke' | 'retailer', tenantId);
    if (channel === 'shopify') {
      const r = await shopify.createFulfillment(c, str(p, 'channelOrderId'), tracking, String(p.carrier ?? 'Bilis Express'));
      // "Already fulfilled": a retry after our commit was lost, or the order's last parcel (the
      // simulated shop fulfils whole orders). Either way the channel knows; anything else is real.
      if (!r.ok && !/already fulfilled/i.test(r.error)) throw new PartnerRejectedError(`Shopify refused the fulfillment: ${r.error}`, 200, r.error);
      await markHealth(tx, c.id, null);
      await reply(tx, d.names, env, 'channel.fulfilled', r.ok ? { fulfillmentId: r.id } : {});
      return;
    }
    if (channel === 'palengke') {
      const r = await palengke.shipOrder(tx, d.secretsKey, c.id, str(p, 'channelOrderId'), tracking);
      // Already shipped: an earlier attempt got through before its answer was lost.
      if (!r.ok && r.error !== 'order_already_shipped') throw new PartnerRejectedError(`Palengke refused ship_order: ${r.error}`, 400, r.error);
      await markHealth(tx, c.id, null);
      await reply(tx, d.names, env, 'channel.fulfilled', {});
      return;
    }
    // Sari Retail: a ship notice per shipment, quantities by PO line number.
    const order = await tx.selectFrom('orders').select('lines').where('id', '=', env.correlationId).executeTakeFirst();
    const poLines = (order?.lines ?? []) as { channelSku: string; lineRef?: string }[];
    const notice = lines.map((l) => {
      const lineNo = poLines.find((x) => x.channelSku === l.channelSku)?.lineRef;
      if (!lineNo) throw new PermanentError(`no PO line number for ${l.channelSku}`);
      return { lineNo, qtyShipped: l.qty };
    });
    const r = await retailer.submitShipNotice(c, { poNumber: str(p, 'channelOrderId'), shipDate: new Date().toISOString().slice(0, 10), trackingNumber: tracking, lines: notice });
    await markHealth(tx, c.id, null);
    await reply(tx, d.names, env, 'channel.fulfilled', { fulfillmentId: r.noticeId });
  },

  async 'channel.cancel'(tx, d, env) {
    const p = env.payload;
    const tenantId = tenantOf(env);
    // None of the channels offers a cancel call to sellers: staff cancel it there by hand.
    await raiseAlert(tx, {
      tenantId,
      severity: 'warning',
      kind: 'channel_cancel_manual',
      message: `Cancel ${str(p, 'channel')} order ${str(p, 'channelOrderId')} in the channel's seller centre (reason: ${String(p.reason ?? 'none')})`,
      detail: { orderId: env.correlationId },
    });
    await addTimeline(tx, { tenantId, orderId: env.correlationId, kind: 'manual_step', message: 'Staff asked to cancel the order in the sales channel' });
    await reply(tx, d.names, env, 'channel.cancelled', {});
  },
};

/** Push one channel SKU's available stock (from inventory sync). */
export async function pushInventory(tx: Tx, d: WorkerDeps, env: Envelope<P>): Promise<void> {
  const p = env.payload;
  const tenantId = tenantOf(env);
  const sku = str(p, 'channelSku');
  const available = Number(p.available);
  const c = await findConnection(tx, d.secretsKey, str(p, 'system') as 'shopify' | 'palengke', tenantId);
  const r = c.system === 'shopify' ? await shopify.setInventory(c, sku, available) : await palengke.updateStock(tx, d.secretsKey, c.id, sku, available);
  if (!r.ok) {
    await raiseAlert(tx, { tenantId, severity: 'warning', kind: 'inventory_push_rejected', message: `${c.name} refused stock for ${sku}: ${r.error}`, detail: { sku } });
    return;
  }
  await markHealth(tx, c.id, null);
  await tx
    .insertInto('inventory_pushes')
    .values({ connection_id: c.id, tenant_id: tenantId, channel_sku: sku, available, pushed_at: new Date() })
    .onConflict((oc) => oc.columns(['connection_id', 'channel_sku']).doUpdateSet({ available, pushed_at: new Date() }))
    .execute();
}

