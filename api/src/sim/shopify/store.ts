import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Selectable } from 'kysely';
import type { DB, SimOrdersTable } from '../../db/schema.js';
import { money, nextOrderNumber, type SimAccount } from '../accounts.js';
import type { ChannelOrderInput, SimOrderRef } from '../channels.js';
import { loadLines } from '../channels.js';
import { hmacBase64 } from '../signing.js';
import { enqueueWebhook } from '../webhooks.js';

export const SHOPIFY_API_VERSION = '2026-01';

interface ShopifyLine {
  id: string;
  sku: string;
  title: string;
  quantity: number;
  priceMinor: number;
}

export interface ShopifyOrderPayload {
  id: string;
  legacyResourceId: string;
  name: string;
  createdAt: string;
  cancelledAt: string | null;
  email: string;
  phone: string;
  customer: { firstName: string; lastName: string };
  shippingAddress: { address1: string; city: string; province: string; zip: string; countryCode: 'PH'; phone: string; name: string };
  lineItems: ShopifyLine[];
  totalMinor: number;
  currencyCode: 'PHP';
  fulfillments: { id: string; trackingNumber: string; trackingCompany: string; createdAt: string }[];
}

type OrderRow = Selectable<SimOrdersTable>;
const gid = (type: string, n: number | string) => `gid://shopify/${type}/${n}`;
const moneySet = (minor: number) => ({ shopMoney: { amount: money(minor), currencyCode: 'PHP' } });

/** The order as the GraphQL Admin API returns it. */
export function toGraphqlOrder(row: OrderRow) {
  const p = row.payload as unknown as ShopifyOrderPayload;
  return {
    id: p.id,
    legacyResourceId: p.legacyResourceId,
    name: p.name,
    createdAt: p.createdAt,
    updatedAt: row.updated_at.toISOString(),
    cancelledAt: p.cancelledAt,
    displayFinancialStatus: 'PAID',
    displayFulfillmentStatus: p.fulfillments.length ? 'FULFILLED' : 'UNFULFILLED',
    email: p.email,
    phone: p.phone,
    customer: p.customer,
    shippingAddress: { ...p.shippingAddress, countryCodeV2: p.shippingAddress.countryCode },
    lineItems: {
      nodes: p.lineItems.map((l) => ({ id: l.id, sku: l.sku, title: l.title, quantity: l.quantity, originalUnitPriceSet: moneySet(l.priceMinor) })),
    },
    totalPriceSet: moneySet(p.totalMinor),
    fulfillments: p.fulfillments.map((f) => ({ id: f.id, trackingInfo: [{ number: f.trackingNumber, company: f.trackingCompany }] })),
  };
}

/** The order as webhooks deliver it (REST shape, snake_case: deliberately not the GraphQL shape). */
export function toWebhookOrder(row: OrderRow) {
  const p = row.payload as unknown as ShopifyOrderPayload;
  const [first, ...rest] = p.shippingAddress.name.split(' ');
  return {
    id: Number(p.legacyResourceId),
    admin_graphql_api_id: p.id,
    name: p.name,
    email: p.email,
    phone: p.phone,
    created_at: p.createdAt,
    updated_at: row.updated_at.toISOString(),
    cancelled_at: p.cancelledAt,
    financial_status: 'paid',
    fulfillment_status: p.fulfillments.length ? 'fulfilled' : null,
    currency: p.currencyCode,
    total_price: money(p.totalMinor),
    line_items: p.lineItems.map((l) => ({
      id: Number(l.id.split('/').pop()),
      sku: l.sku,
      title: l.title,
      quantity: l.quantity,
      price: money(l.priceMinor),
    })),
    shipping_address: {
      first_name: first,
      last_name: rest.join(' '),
      address1: p.shippingAddress.address1,
      city: p.shippingAddress.city,
      province: p.shippingAddress.province,
      zip: p.shippingAddress.zip,
      country_code: 'PH',
      phone: p.shippingAddress.phone,
    },
  };
}

async function sendWebhook(db: Kysely<DB>, account: SimAccount, topic: 'orders/create' | 'orders/cancelled', row: OrderRow, now: Date) {
  if (!account.webhook_url) return;
  const body = JSON.stringify(toWebhookOrder(row));
  await enqueueWebhook(
    db,
    {
      accountId: account.id,
      system: 'shopify',
      topic,
      url: account.webhook_url,
      body,
      headers: {
        'content-type': 'application/json',
        'x-shopify-topic': topic,
        'x-shopify-shop-domain': account.credentials.shopDomain!,
        'x-shopify-webhook-id': randomUUID(),
        'x-shopify-api-version': SHOPIFY_API_VERSION,
        'x-shopify-hmac-sha256': hmacBase64(account.credentials.webhookSecret!, body),
      },
    },
    now,
  );
}

export async function createShopifyOrder(db: Kysely<DB>, account: SimAccount, input: ChannelOrderInput, now: Date): Promise<SimOrderRef> {
  const lines = await loadLines(db, account.tenant_slug!, input.lines);
  const n = await nextOrderNumber(db);
  const [firstName = '', ...last] = input.customer.name.split(' ');
  const payload: ShopifyOrderPayload = {
    id: gid('Order', n),
    legacyResourceId: String(n),
    name: `#${n}`,
    createdAt: now.toISOString(),
    cancelledAt: null,
    email: input.customer.email,
    phone: input.customer.phone,
    customer: { firstName, lastName: last.join(' ') },
    shippingAddress: {
      address1: input.customer.address.line1,
      city: input.customer.address.city,
      province: input.customer.address.province,
      zip: input.customer.address.postalCode,
      countryCode: 'PH',
      phone: input.customer.phone,
      name: input.customer.name,
    },
    lineItems: lines.map((l, i) => ({
      id: gid('LineItem', n * 10 + i),
      sku: l.product.channel_sku,
      title: l.product.title,
      quantity: l.qty,
      priceMinor: l.product.price_minor,
    })),
    totalMinor: lines.reduce((s, l) => s + l.qty * l.product.price_minor, 0),
    currencyCode: 'PHP',
    fulfillments: [],
  };
  return db.transaction().execute(async (tx) => {
    const row = await tx
      .insertInto('sim.orders')
      .values({
        account_id: account.id,
        external_id: String(n),
        number: payload.name,
        status: 'open',
        payload: JSON.stringify(payload),
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await sendWebhook(tx, account, 'orders/create', row, now);
    return { accountId: account.id, system: 'shopify' as const, externalId: String(n), number: payload.name };
  });
}

export async function cancelShopifyOrder(db: Kysely<DB>, account: SimAccount, externalId: string, now: Date): Promise<boolean> {
  return db.transaction().execute(async (tx) => {
    const row = await tx
      .selectFrom('sim.orders')
      .selectAll()
      .where('account_id', '=', account.id)
      .where('external_id', '=', externalId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return false;
    if (row.status === 'cancelled') return true;
    if (row.status !== 'open') return false;
    const updated = await tx
      .updateTable('sim.orders')
      .set({
        status: 'cancelled',
        updated_at: now,
        payload: sql`payload || jsonb_build_object('cancelledAt', ${now.toISOString()}::text)`,
      })
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await sendWebhook(tx, account, 'orders/cancelled', updated, now);
    return true;
  });
}

export function orderByGid(db: Kysely<DB>, accountId: string, id: string) {
  const n = /^gid:\/\/shopify\/Order\/(\d+)$/.exec(id)?.[1];
  if (!n) return Promise.resolve(undefined);
  return db.selectFrom('sim.orders').selectAll().where('account_id', '=', accountId).where('external_id', '=', n).executeTakeFirst();
}
