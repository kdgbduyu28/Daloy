import { sql, type Kysely, type Selectable } from 'kysely';
import type { DB, SimOrdersTable } from '../../db/schema.js';
import { nextOrderNumber, type SimAccount } from '../accounts.js';
import type { ChannelOrderInput, SimOrderRef } from '../channels.js';
import { loadLines } from '../channels.js';
import { hmacHex } from '../signing.js';

export const PALENGKE_TOKEN_TTL_SECONDS = 4 * 3600;

/** sign = hex HMAC-SHA256(partnerKey, partnerId + path + timestamp [+ accessToken + shopId]). */
export function palengkeSign(partnerKey: string, partnerId: string, path: string, timestamp: number | string, accessToken = '', shopId = ''): string {
  return hmacHex(partnerKey, `${partnerId}${path}${timestamp}${accessToken}${shopId}`);
}

export type PalengkeStatus = 'READY_TO_SHIP' | 'SHIPPED' | 'CANCELLED';

export function toPalengkeDetail(row: Selectable<SimOrdersTable>) {
  return {
    ...(row.payload as { order_sn: string } & Record<string, unknown>),
    order_status: row.status as PalengkeStatus,
    update_time: Math.floor(row.updated_at.getTime() / 1000),
  };
}

export async function createPalengkeOrder(db: Kysely<DB>, account: SimAccount, input: ChannelOrderInput, now: Date): Promise<SimOrderRef> {
  const lines = await loadLines(db, account.tenant_slug!, input.lines);
  const n = await nextOrderNumber(db);
  const ymd = now.toISOString().slice(2, 10).replaceAll('-', '');
  const orderSn = `${ymd}${n.toString(36).toUpperCase()}`;
  const handle = input.customer.name.toLowerCase().replace(/[^a-z]+/g, '_') + String(n % 1000);
  const payload = {
    order_sn: orderSn,
    create_time: Math.floor(now.getTime() / 1000),
    buyer_username: handle,
    currency: 'PHP',
    total_amount: lines.reduce((s, l) => s + l.qty * l.product.price_minor, 0) / 100,
    recipient_address: {
      name: input.customer.name,
      phone: input.customer.phone,
      full_address: `${input.customer.address.line1}, ${input.customer.address.city}, ${input.customer.address.province}`,
      city: input.customer.address.city,
      state: input.customer.address.province,
      zipcode: input.customer.address.postalCode,
      region: 'PH',
    },
    item_list: lines.map((l) => ({
      item_name: l.product.title,
      model_sku: l.product.channel_sku,
      model_quantity_purchased: l.qty,
      model_discounted_price: l.product.price_minor / 100,
    })),
    tracking_number: null as string | null,
  };
  await db
    .insertInto('sim.orders')
    .values({
      account_id: account.id,
      external_id: orderSn,
      number: orderSn,
      status: 'READY_TO_SHIP',
      payload: JSON.stringify(payload),
      created_at: now,
      updated_at: now,
    })
    .execute();
  return { accountId: account.id, system: 'palengke', externalId: orderSn, number: orderSn };
}

export async function cancelPalengkeOrder(db: Kysely<DB>, account: SimAccount, externalId: string, now: Date): Promise<boolean> {
  const r = await db
    .updateTable('sim.orders')
    .set({ status: 'CANCELLED', updated_at: now })
    .where('account_id', '=', account.id)
    .where('external_id', '=', externalId)
    .where('status', 'in', ['READY_TO_SHIP', 'CANCELLED'])
    .returning('id')
    .executeTakeFirst();
  return !!r;
}

/** Rotate the access and refresh tokens; null when the refresh token is not the current one. */
export async function refreshPalengkeTokens(db: Kysely<DB>, accountId: string, refreshToken: string, fresh: { accessToken: string; refreshToken: string }, now: Date) {
  const expiresAt = new Date(now.getTime() + PALENGKE_TOKEN_TTL_SECONDS * 1000).toISOString();
  const patch = JSON.stringify({ accessToken: fresh.accessToken, refreshToken: fresh.refreshToken, accessTokenExpiresAt: expiresAt });
  const row = await db
    .updateTable('sim.accounts')
    .set({ credentials: sql`credentials || ${patch}::jsonb` })
    .where('id', '=', accountId)
    .where(sql<string>`credentials ->> 'refreshToken'`, '=', refreshToken)
    .returning('id')
    .executeTakeFirst();
  return row ? { ...fresh, expireIn: PALENGKE_TOKEN_TTL_SECONDS } : null;
}
