import type { Connection } from '../connections/store.js';
import type { ShipTo } from '../orders/canonical.js';
import type { Parcel } from '../workflows/contract.js';
import { partnerRequest, pathPattern } from './http.js';

/** Bilis Express (docs/partners/bilis-express.md). */
export interface Rate {
  service: 'STANDARD' | 'EXPRESS';
  amountMinor: number;
  currency: string;
  etaDays: number;
}
export interface Label {
  trackingNumber: string;
  labelUrl: string;
  amountMinor: number;
  service: string;
}

const call = <T>(c: Connection, path: string, json: unknown, accept?: number[]) =>
  partnerRequest<T>({ partner: 'carrier', operation: `POST ${pathPattern(path)}`, label: `Bilis Express POST ${path}`, method: 'POST', url: `${c.baseUrl}${path}`, headers: { authorization: `Bearer ${c.secrets.apiKey}` }, json, accept });

export async function rates(c: Connection, clientCode: string, parcel: Parcel, shipTo: ShipTo): Promise<Rate[]> {
  return (await call<{ rates: Rate[] }>(c, '/rates', { clientCode, parcel, shipTo })).body.rates;
}

/** Cheapest service wins; ties go to the faster one. */
export const cheapest = (rs: Rate[]) => [...rs].sort((a, b) => a.amountMinor - b.amountMinor || a.etaDays - b.etaDays)[0];

export interface LabelRequest {
  clientCode: string;
  service: string;
  parcel: Parcel;
  shipTo: ShipTo;
  reference: string;
  /** Cash to collect at the door; left out when there is none. */
  codAmountMinor?: number;
  deliveryNotes?: string;
}

/** Buying twice with the same reference returns the same label, so retries never buy two. */
export async function buyLabel(c: Connection, a: LabelRequest) {
  const r = await call<Label & { error?: string; message?: string }>(c, '/shipments', a, [400, 422]);
  return r.status >= 400 ? ({ ok: false, error: r.body.error ?? r.body.message ?? `HTTP ${r.status}` } as const) : ({ ok: true, label: r.body } as const);
}

export async function voidLabel(c: Connection, trackingNumber: string) {
  const r = await call<{ error?: string }>(c, `/shipments/${encodeURIComponent(trackingNumber)}/void`, {}, [409]);
  return r.status === 409 ? ({ ok: false, error: r.body.error ?? 'conflict' } as const) : ({ ok: true } as const);
}
