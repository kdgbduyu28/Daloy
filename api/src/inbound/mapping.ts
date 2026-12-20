import { readFileSync } from 'node:fs';
import { FormatRegistry } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { XMLParser } from 'fast-xml-parser';
import { XmlParser, Xslt } from 'xslt-processor';
import type { ShopifyGqlOrder } from '../connectors/shopify.js';
import type { PalengkeOrderDetail } from '../connectors/palengke.js';
import { PermanentError } from '../messaging/errors.js';
import { CanonicalOrderSchema, type CanonicalOrder } from '../orders/canonical.js';
import { applyRules, type FieldRules, type FieldSystem } from './fields.js';

// Value.Check knows no formats until they are registered (Fastify's ajv has its own).
if (!FormatRegistry.Has('date-time')) FormatRegistry.Set('date-time', (v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(v) && !Number.isNaN(Date.parse(v)));

const minor = (amount: string | number) => Math.round(Number(amount) * 100);
const cut = (s: unknown, n: number) => String(s ?? '').slice(0, n);

/** Throws PermanentError naming the first problems, so a bad order is parked with a reason. */
export function checked(o: CanonicalOrder): CanonicalOrder {
  if (Value.Check(CanonicalOrderSchema, o)) return o;
  const errs = [...Value.Errors(CanonicalOrderSchema, o)].slice(0, 3).map((e) => `${e.path}: ${e.message}`);
  throw new PermanentError(`order does not fit the canonical shape: ${errs.join('; ')}`);
}

/** Shopify webhook body: the REST shape (snake_case). */
export interface ShopifyRestOrder {
  id: number;
  admin_graphql_api_id: string;
  name: string;
  email?: string;
  phone?: string;
  created_at: string;
  cancelled_at: string | null;
  note?: string | null;
  line_items: { id: number; sku: string; title?: string; variant_title?: string | null; vendor?: string | null; quantity: number; price: string }[];
  shipping_address: { first_name?: string; last_name?: string; company?: string | null; address1: string; address2?: string | null; city: string; province: string; zip: string; phone?: string };
}

export function fromShopifyRest(o: ShopifyRestOrder, rules: FieldRules = {}): CanonicalOrder {
  const a = o.shipping_address;
  const name = cut([a.first_name, a.last_name].filter(Boolean).join(' '), 200);
  const order: CanonicalOrder = {
    channel: 'shopify',
    channelOrderId: o.admin_graphql_api_id,
    channelOrderNumber: o.name,
    customer: { name, ...(o.email ? { email: cut(o.email, 200) } : {}), ...(o.phone ? { phone: cut(o.phone, 40) } : {}) },
    shipTo: { name, line1: cut(a.address1, 300), city: cut(a.city, 100), province: cut(a.province, 100), postalCode: cut(a.zip, 20), country: 'PH', ...(a.phone ? { phone: cut(a.phone, 40) } : {}) },
    lines: o.line_items.map((l) => ({ channelSku: l.sku, lineRef: String(l.id), title: l.title ? cut(l.title, 300) : undefined, qty: l.quantity, unitPriceMinor: minor(l.price) })),
    currency: 'PHP',
    placedAt: o.created_at,
  };
  const values = {
    order: {
      name, firstName: a.first_name, lastName: a.last_name, company: a.company, address1: a.address1, address2: a.address2,
      city: a.city, province: a.province, zip: a.zip, shipPhone: a.phone, email: o.email, phone: o.phone, note: o.note,
    },
    lines: o.line_items.map((l) => ({ title: l.title, variantTitle: l.variant_title, vendor: l.vendor, sku: l.sku })),
  };
  return checked(applyRules(order, values, rules));
}

/** Shopify GraphQL order node (backup poll). Same canonical result as the webhook. */
export function fromShopifyGql(o: ShopifyGqlOrder, rules: FieldRules = {}): CanonicalOrder {
  const a = o.shippingAddress;
  const order: CanonicalOrder = {
    channel: 'shopify',
    channelOrderId: o.id,
    channelOrderNumber: o.name,
    customer: { name: cut(a.name, 200), ...(o.email ? { email: cut(o.email, 200) } : {}), ...(o.phone ? { phone: cut(o.phone, 40) } : {}) },
    shipTo: { name: cut(a.name, 200), line1: cut(a.address1, 300), city: cut(a.city, 100), province: cut(a.province, 100), postalCode: cut(a.zip, 20), country: 'PH', ...(a.phone ? { phone: cut(a.phone, 40) } : {}) },
    lines: o.lineItems.nodes.map((l) => ({
      channelSku: l.sku,
      lineRef: l.id.split('/').pop()!,
      title: cut(l.title, 300),
      qty: l.quantity,
      unitPriceMinor: minor(l.originalUnitPriceSet.shopMoney.amount),
    })),
    currency: 'PHP',
    placedAt: o.createdAt,
  };
  const values = {
    order: {
      name: a.name, firstName: a.firstName, lastName: a.lastName, company: a.company, address1: a.address1, address2: a.address2,
      city: a.city, province: a.province, zip: a.zip, shipPhone: a.phone, email: o.email, phone: o.phone, note: o.note,
    },
    lines: o.lineItems.nodes.map((l) => ({ title: l.title, variantTitle: l.variantTitle, vendor: l.vendor, sku: l.sku })),
  };
  return checked(applyRules(order, values, rules));
}

export function fromPalengke(o: PalengkeOrderDetail, rules: FieldRules = {}): CanonicalOrder {
  const a = o.recipient_address;
  const order: CanonicalOrder = {
    channel: 'palengke',
    channelOrderId: o.order_sn,
    channelOrderNumber: o.order_sn,
    customer: { name: cut(o.buyer_username, 200), ...(a.phone ? { phone: cut(a.phone, 40) } : {}) },
    shipTo: {
      name: cut(a.name, 200),
      line1: cut(a.full_address.split(',')[0]?.trim(), 300),
      city: cut(a.city, 100),
      province: cut(a.state, 100),
      postalCode: cut(a.zipcode, 20),
      country: 'PH',
      ...(a.phone ? { phone: cut(a.phone, 40) } : {}),
    },
    lines: o.item_list.map((l) => ({ channelSku: l.model_sku, title: cut(l.item_name, 300), qty: l.model_quantity_purchased, unitPriceMinor: minor(l.model_discounted_price) })),
    currency: 'PHP',
    placedAt: new Date(o.create_time * 1000).toISOString(),
  };
  const values = {
    order: { buyer: o.buyer_username, name: a.name, phone: a.phone, fullAddress: a.full_address, city: a.city, state: a.state, zipcode: a.zipcode, region: a.region },
    lines: o.item_list.map((l) => ({ itemName: l.item_name, modelSku: l.model_sku })),
  };
  return checked(applyRules(order, values, rules));
}

export const DEFAULT_XSLT = readFileSync(new URL('./xslt/sari-po.xsl', import.meta.url), 'utf8');
const xml = new XMLParser({ ignoreAttributes: true, parseTagValue: false, processEntities: false, isArray: (name) => name === 'line' });

/** Sari SubmitPurchaseOrder SOAP body → canonical order, through the brand's XSLT. */
export async function fromSariPurchaseOrder(soap: string, xslt = DEFAULT_XSLT): Promise<CanonicalOrder> {
  if (/<!DOCTYPE|<!ENTITY/i.test(soap)) throw new PermanentError('purchase order XML must not carry a DTD');
  const p = new XmlParser();
  let out: string;
  try {
    out = await new Xslt().xsltProcess(p.xmlParse(soap), p.xmlParse(xslt));
  } catch (err) {
    throw new PermanentError(`purchase order is not well-formed XML: ${(err as Error).message}`);
  }
  const o = (xml.parse(out) as { order?: Record<string, unknown> }).order;
  if (!o) throw new PermanentError('no SubmitPurchaseOrder in the SOAP body');
  const s = (o.shipTo ?? {}) as Record<string, string>;
  const lines = ((o.lines as { line?: Record<string, string>[] } | undefined)?.line ?? []).map((l) => ({
    channelSku: cut(l.sku, 100),
    lineRef: cut(l.lineNo, 100),
    title: l.title ? cut(l.title, 300) : undefined,
    qty: Number(l.qty),
    unitPriceMinor: minor(l.unitCost ?? 0),
  }));
  const date = String(o.orderDate ?? '');
  return checked({
    channel: 'retailer',
    channelOrderId: cut(o.poNumber, 100),
    channelOrderNumber: cut(o.poNumber, 100),
    customer: { name: 'Sari Retail Group' },
    shipTo: { name: cut(s.name, 200), line1: cut(s.line1, 300), city: cut(s.city, 100), province: cut(s.province, 100), postalCode: cut(s.postalCode, 20), country: 'PH' },
    lines,
    currency: 'PHP',
    placedAt: /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T00:00:00+08:00` : date,
  });
}

/** Made-up orders with every optional field filled, to show what a field mapping does. */
const SAMPLE_SHOPIFY: ShopifyRestOrder = {
  id: 1001, admin_graphql_api_id: 'gid://shopify/Order/1001', name: '#1001', email: 'maria@example.test', phone: '09170000001',
  created_at: '2026-12-05T09:00:00+08:00', cancelled_at: null, note: 'Leave with the guard',
  line_items: [{ id: 1, sku: 'SAMPLE-SKU', title: 'Sample Coffee', variant_title: '250 g', vendor: 'Sample Brand', quantity: 2, price: '450.00' }],
  shipping_address: {
    first_name: 'Maria', last_name: 'Santos', company: 'Santos Trading', address1: '12 Mabini St.', address2: 'Barangay Malaya',
    city: 'Quezon City', province: 'Metro Manila', zip: '1101', phone: '09170000002',
  },
};
const SAMPLE_PALENGKE: PalengkeOrderDetail = {
  order_sn: 'SAMPLE-1', order_status: 'READY_TO_SHIP', create_time: 1_796_432_400, buyer_username: 'maria_s', total_amount: 900,
  recipient_address: { name: 'Maria Santos', phone: '09170000002', full_address: '12 Mabini St., Barangay Malaya, Quezon City, Metro Manila', city: 'Quezon City', state: 'Metro Manila', zipcode: '1101', region: 'PH' },
  item_list: [{ item_name: 'Sample Coffee 250 g', model_sku: 'SAMPLE-SKU', model_quantity_purchased: 2, model_discounted_price: 450 }],
};
export const sampleOrder = (system: FieldSystem, rules: FieldRules = {}): CanonicalOrder =>
  system === 'shopify' ? fromShopifyRest(SAMPLE_SHOPIFY, rules) : fromPalengke(SAMPLE_PALENGKE, rules);

/** A known-good purchase order, used to check an XSLT before it is saved. */
export const SAMPLE_PURCHASE_ORDER = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sari="urn:sari:b2b:v1"><soap:Body>
<sari:SubmitPurchaseOrder><sari:PONumber>SRG-PO-SAMPLE</sari:PONumber><sari:OrderDate>2026-12-05</sari:OrderDate>
<sari:ShipTo><sari:Name>Sari DC</sari:Name><sari:Address1>1 Warehouse Rd</sari:Address1><sari:City>Pasig</sari:City><sari:Province>Metro Manila</sari:Province><sari:PostalCode>1600</sari:PostalCode></sari:ShipTo>
<sari:Lines><sari:Line><sari:LineNo>1</sari:LineNo><sari:BuyerItemCode>SAMPLE-SKU</sari:BuyerItemCode><sari:Description>Sample</sari:Description><sari:Qty>2</sari:Qty><sari:UnitCost>100.00</sari:UnitCost></sari:Line></sari:Lines>
</sari:SubmitPurchaseOrder></soap:Body></soap:Envelope>`;
