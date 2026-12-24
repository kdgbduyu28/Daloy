import type { Connection } from '../connections/store.js';
import { PartnerRejectedError, PartnerTransientError, partnerRequest, sharedLimiter } from './http.js';

/** Shopify Admin GraphQL (docs/partners/shopify.md). Works against the simulator and a real store. */
export const SHOPIFY_API_VERSION = '2026-01';

const QUERIES = {
  OrdersSince: `query OrdersSince($query: String, $after: String) {
  orders(first: 25, after: $after, sortKey: UPDATED_AT, query: $query) {
    nodes { id name createdAt updatedAt cancelledAt email phone note
      shippingAddress { name firstName lastName company address1 address2 city province zip countryCodeV2 phone }
      lineItems(first: 100) { nodes { id sku title variantTitle vendor quantity originalUnitPriceSet { shopMoney { amount currencyCode } } } } }
    pageInfo { hasNextPage endCursor }
  }
}`,
  FulfillmentCreate: `mutation FulfillmentCreate($orderId: ID!, $trackingNumber: String!, $trackingCompany: String!) {
  fulfillmentCreate(fulfillment: { orderId: $orderId, trackingInfo: { number: $trackingNumber, company: $trackingCompany } }) {
    fulfillment { id status }
    userErrors { field message }
  }
}`,
  InventorySet: `mutation InventorySet($sku: String!, $available: Int!) {
  inventorySetQuantities(input: { name: "available", reason: "correction", quantities: [{ sku: $sku, quantity: $available }] }) {
    userErrors { field message }
  }
}`,
} as const;

export type ShopifyOperation = keyof typeof QUERIES;

export async function shopifyGraphql<T>(c: Connection, operationName: ShopifyOperation, variables: Record<string, unknown>): Promise<T> {
  await sharedLimiter.take(`shopify:${c.id}`, 2, 40);
  const r = await partnerRequest<{ data?: T; errors?: unknown }>({
    partner: 'shopify',
    operation: operationName,
    label: `Shopify ${c.config.shopDomain} ${operationName}`,
    url: c.baseUrl,
    headers: { 'x-shopify-access-token': c.secrets.accessToken! },
    json: { operationName, variables, query: QUERIES[operationName] },
  });
  // GraphQL errors come back as HTTP 200: they are bugs in our request, not partner hiccups.
  if (r.body.errors) {
    const msg = typeof r.body.errors === 'string' ? r.body.errors : JSON.stringify(r.body.errors).slice(0, 300);
    if (msg.includes('Throttled')) throw new PartnerTransientError(`Shopify ${operationName}: throttled`, 429);
    throw new PartnerRejectedError(`Shopify ${operationName}: ${msg}`, 200, r.body.errors);
  }
  if (!r.body.data) throw new PartnerTransientError(`Shopify ${operationName}: no data in the answer`);
  return r.body.data;
}

export interface ShopifyGqlOrder {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  cancelledAt: string | null;
  email?: string;
  phone?: string;
  note?: string | null;
  shippingAddress: { name: string; firstName?: string | null; lastName?: string | null; company?: string | null; address1: string; address2?: string | null; city: string; province: string; zip: string; countryCodeV2: string; phone?: string };
  lineItems: { nodes: { id: string; sku: string; title: string; variantTitle?: string | null; vendor?: string | null; quantity: number; originalUnitPriceSet: { shopMoney: { amount: string } } }[] };
}

export async function ordersSince(c: Connection, updatedAtMin: string, after: string | null) {
  const d = await shopifyGraphql<{ orders: { nodes: ShopifyGqlOrder[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }>(c, 'OrdersSince', {
    query: `updated_at:>='${updatedAtMin}'`,
    updatedAtMin, // read by the simulator, which ignores the query text
    after,
  });
  return d.orders;
}

type UserErrors = { field?: string[]; message: string }[];

export async function createFulfillment(c: Connection, orderId: string, trackingNumber: string, trackingCompany: string) {
  const d = await shopifyGraphql<{ fulfillmentCreate: { fulfillment: { id: string } | null; userErrors: UserErrors } }>(c, 'FulfillmentCreate', { orderId, trackingNumber, trackingCompany });
  const errs = d.fulfillmentCreate.userErrors;
  return errs.length ? ({ ok: false, error: errs.map((e) => e.message).join('; ') } as const) : ({ ok: true, id: d.fulfillmentCreate.fulfillment?.id } as const);
}

export async function setInventory(c: Connection, sku: string, available: number) {
  const d = await shopifyGraphql<{ inventorySetQuantities: { userErrors: UserErrors } }>(c, 'InventorySet', { sku, available });
  const errs = d.inventorySetQuantities.userErrors;
  return errs.length ? ({ ok: false, error: errs.map((e) => e.message).join('; ') } as const) : ({ ok: true } as const);
}
