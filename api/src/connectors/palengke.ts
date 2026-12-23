import { createHmac } from 'node:crypto';
import { connectionById, saveSecrets, type Connection } from '../connections/store.js';
import type { Tx } from '../db/client.js';
import { PermanentError } from '../messaging/errors.js';
import { PartnerTransientError, partnerRequest, sharedLimiter } from './http.js';

/** Palengke Marketplace Open API v2 (docs/partners/palengke.md). */

const sign = (key: string, ...parts: (string | number)[]) => createHmac('sha256', key).update(parts.join(''), 'utf8').digest('hex');
const nowS = () => Math.floor(Date.now() / 1000);
/** Refresh this long before the access token expires. */
const REFRESH_MARGIN_MS = 10 * 60_000;

/** `/api/v2/…`: what the signature covers (no host prefix, no query). */
const signedPath = (c: Connection, path: string) => `${new URL(c.baseUrl).pathname.replace(/^.*(?=\/api\/v2)/, '')}${path}`;

interface Envelope<T> {
  error: string;
  message: string;
  response?: T;
}

/**
 * Refresh the token pair. The refresh token is single-use, so this runs under a lock on the
 * connection row: a second caller waits, then sees the new pair and does not refresh again.
 * The new pair is saved in the caller's transaction.
 */
export async function ensureFreshToken(tx: Tx, key: string, connectionId: string, opts: { force?: boolean; staleToken?: string } = {}): Promise<Connection> {
  const c = await connectionById(tx, key, connectionId, { lock: true });
  if (!c) throw new PermanentError(`Palengke connection ${connectionId} is missing or disabled`);
  const expires = Date.parse(c.secrets.accessTokenExpiresAt ?? '');
  const alreadyRefreshed = opts.staleToken !== undefined && opts.staleToken !== c.secrets.accessToken;
  if (alreadyRefreshed || (!opts.force && Number.isFinite(expires) && expires - Date.now() > REFRESH_MARGIN_MS)) return c;

  const path = '/auth/access_token/refresh';
  const ts = nowS();
  const s = c.secrets;
  const q = new URLSearchParams({ partner_id: s.partnerId!, timestamp: String(ts), sign: sign(s.partnerKey!, s.partnerId!, signedPath(c, path), ts) });
  const r = await partnerRequest<{ error: string; message: string; access_token: string; refresh_token: string; expire_in: number }>({
    partner: 'palengke',
    operation: `POST ${path}`,
    label: 'Palengke token refresh',
    url: `${c.baseUrl}${path}?${q}`,
    json: { refresh_token: s.refreshToken, shop_id: c.config.shopId, partner_id: s.partnerId },
  });
  const secrets = {
    ...s,
    accessToken: r.body.access_token,
    refreshToken: r.body.refresh_token,
    accessTokenExpiresAt: new Date(Date.now() + r.body.expire_in * 1000).toISOString(),
  };
  await saveSecrets(tx, key, c.id, secrets);
  return { ...c, secrets };
}

async function shopCall<T>(c: Connection, method: 'GET' | 'POST', path: string, params: Record<string, string | number>, body?: unknown, accept: number[] = []) {
  await sharedLimiter.take(`palengke:${c.id}`, 10, 10);
  const s = c.secrets;
  const ts = nowS();
  const q = new URLSearchParams({
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
    partner_id: s.partnerId!,
    timestamp: String(ts),
    access_token: s.accessToken!,
    shop_id: c.config.shopId!,
    sign: sign(s.partnerKey!, s.partnerId!, signedPath(c, path), ts, s.accessToken!, c.config.shopId!),
  });
  return partnerRequest<Envelope<T> & T>({ partner: 'palengke', operation: `${method} ${path}`, label: `Palengke ${method} ${path}`, method, url: `${c.baseUrl}${path}?${q}`, json: body, accept: [401, ...accept] });
}

/** A shop call that refreshes the token once if the marketplace says it expired. */
export async function palengke<T>(tx: Tx, key: string, connectionId: string, method: 'GET' | 'POST', path: string, params: Record<string, string | number> = {}, body?: unknown, accept: number[] = []) {
  let c = await ensureFreshToken(tx, key, connectionId);
  let r = await shopCall<T>(c, method, path, params, body, accept);
  if (r.status === 401 && r.body.error === 'token_expired') {
    c = await ensureFreshToken(tx, key, connectionId, { force: true, staleToken: c.secrets.accessToken });
    r = await shopCall<T>(c, method, path, params, body, accept);
  }
  // Still 401 after a refresh: usually an expired-token outage at the marketplace; retry later.
  if (r.status === 401) throw new PartnerTransientError(`Palengke ${path}: ${r.body.error} ${r.body.message}`, 401);
  return r;
}

export interface PalengkeOrderDetail {
  order_sn: string;
  order_status: 'READY_TO_SHIP' | 'SHIPPED' | 'CANCELLED';
  create_time: number;
  update_time?: number;
  buyer_username: string;
  total_amount: number;
  recipient_address: { name: string; phone?: string; full_address: string; city: string; state: string; zipcode: string; region?: string };
  item_list: { item_name: string; model_sku: string; model_quantity_purchased: number; model_discounted_price: number }[];
}

export async function orderList(tx: Tx, key: string, id: string, timeFrom: number, timeTo: number, cursor: string) {
  const r = await palengke<{ order_list: { order_sn: string; order_status: string; update_time: number }[]; more: boolean; next_cursor: string }>(
    tx, key, id, 'GET', '/order/get_order_list',
    { time_range_field: 'update_time', time_from: timeFrom, time_to: timeTo, page_size: 50, ...(cursor ? { cursor } : {}) },
  );
  return r.body.response!;
}

export async function orderDetails(tx: Tx, key: string, id: string, sns: string[]) {
  const r = await palengke<{ order_list: PalengkeOrderDetail[] }>(tx, key, id, 'GET', '/order/get_order_detail', { order_sn_list: sns.join(',') });
  return r.body.response!.order_list;
}

export async function shipOrder(tx: Tx, key: string, id: string, orderSn: string, trackingNumber: string) {
  const r = await palengke(tx, key, id, 'POST', '/logistics/ship_order', {}, { order_sn: orderSn, tracking_number: trackingNumber }, [400]);
  if (r.status === 400) return { ok: false, error: r.body.error } as const;
  return { ok: true } as const;
}

export async function updateStock(tx: Tx, key: string, id: string, sku: string, stock: number) {
  const r = await palengke(tx, key, id, 'POST', '/product/update_stock', {}, { item_sku: sku, stock }, [400]);
  if (r.status === 400) return { ok: false, error: r.body.error } as const;
  return { ok: true } as const;
}
