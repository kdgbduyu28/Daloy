import type { Connection } from '../connections/store.js';
import type { ShipTo } from '../orders/canonical.js';
import type { WarehouseLine } from '../workflows/contract.js';
import { partnerRequest, pathPattern } from './http.js';

/** Pantalan WMS (docs/partners/pantalan-wms.md). */
export interface WmsOrderView {
  id: string;
  status: 'accepted' | 'picking' | 'packed' | 'labelled' | 'shipped' | 'cancelled';
  externalRef: string;
}

const call = <T>(c: Connection, method: 'GET' | 'POST', path: string, json?: unknown, accept?: number[]) =>
  partnerRequest<T>({ partner: 'wms', operation: `${method} ${pathPattern(path)}`, label: `Pantalan WMS ${method} ${path.split('?')[0]}`, method, url: `${c.baseUrl}${path}`, headers: { 'x-api-key': c.secrets.apiKey! }, json, accept });

export async function submitOrder(c: Connection, o: { clientCode: string; externalRef: string; channelOrderNumber: string; lines: WarehouseLine[]; shipTo: ShipTo }) {
  const r = await call<WmsOrderView & { error?: string; skus?: string[] }>(c, 'POST', '/orders', o, [422]);
  return r.status === 422 ? ({ ok: false, error: r.body.error ?? 'rejected', skus: r.body.skus ?? [] } as const) : ({ ok: true, order: r.body } as const);
}

export async function attachLabel(c: Connection, wmsOrderId: string, label: { trackingNumber: string; labelUrl: string }) {
  const r = await call<{ error?: string; status?: string }>(c, 'POST', `/orders/${wmsOrderId}/label`, label, [409]);
  // A retry after the label was attached (or the parcel already left) is a success, not an error.
  if (r.status === 409 && r.body.status !== 'labelled' && r.body.status !== 'shipped') return { ok: false, status: r.body.status ?? 'unknown' } as const;
  return { ok: true } as const;
}

export async function cancelOrder(c: Connection, wmsOrderId: string) {
  const r = await call<{ error?: string }>(c, 'POST', `/orders/${wmsOrderId}/cancel`, {}, [409]);
  return r.status === 409 ? ({ ok: false, error: r.body.error ?? 'conflict' } as const) : ({ ok: true } as const);
}

export async function inventory(c: Connection, clientCode: string) {
  const r = await call<{ items: { sku: string; onHand: number; reserved: number; available: number }[] }>(c, 'GET', `/inventory?clientCode=${encodeURIComponent(clientCode)}`);
  return r.body.items;
}
