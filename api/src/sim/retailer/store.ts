import type { Kysely } from 'kysely';
import type { DB } from '../../db/schema.js';
import { accountById, money, nextOrderNumber } from '../accounts.js';
import { CITIES, RETAIL_BRANCHES, STREETS } from '../../demo/catalogue.js';
import { loadLines, SimInputError, type SimOrderRef } from '../channels.js';
import { simSignatureHeaders } from '../signing.js';
import { enqueueWebhook } from '../webhooks.js';
import { sariXml, soapEnvelope } from '../xml.js';

export const PO_ACTION = 'urn:sari:SubmitPurchaseOrder';
export const SHIP_NOTICE_ACTION = 'urn:sari:SubmitShipNotice';

export interface PoLine {
  lineNo: number;
  buyerItemCode: string;
  description: string;
  qty: number;
  unitCostMinor: number;
}

export interface PoPayload {
  poNumber: string;
  orderDate: string;
  shipTo: { name: string; address1: string; city: string; province: string; postalCode: string };
  lines: PoLine[];
  shipped: Record<string, number>;
  shipNotices: { trackingNumber: string; carrier: string; shipDate: string; lines: { lineNo: number; qtyShipped: number }[] }[];
}

/** Sari Retail Group sends a purchase order to the supplier's (Daloy's) SOAP endpoint. */
export async function createPurchaseOrder(
  db: Kysely<DB>,
  accountId: string,
  lines: { channelSku: string; qty: number }[],
  now = new Date(),
  branchIndex = 0,
): Promise<SimOrderRef> {
  const account = await accountById(db, accountId);
  if (!account || account.system !== 'retailer') throw new SimInputError(`no Sari Retail account ${accountId}`);
  const loaded = await loadLines(db, account.tenant_slug!, lines);
  const n = await nextOrderNumber(db);
  const poNumber = `SRG-PO-${String(n).slice(-6)}`;
  const city = CITIES[branchIndex % CITIES.length]!;
  const payload: PoPayload = {
    poNumber,
    orderDate: now.toISOString().slice(0, 10),
    shipTo: {
      name: RETAIL_BRANCHES[branchIndex % RETAIL_BRANCHES.length]!,
      address1: `${100 + branchIndex} ${STREETS[branchIndex % STREETS.length]}`,
      city: city.city,
      province: city.province,
      postalCode: city.postalCode,
    },
    // Wholesale cost: 80% of the shop price.
    lines: loaded.map((l, i) => ({
      lineNo: i + 1,
      buyerItemCode: l.product.channel_sku,
      description: l.product.title,
      qty: l.qty,
      unitCostMinor: Math.round(l.product.price_minor * 0.8),
    })),
    shipped: {},
    shipNotices: [],
  };
  const body = soapEnvelope(
    `    <sari:SubmitPurchaseOrder>\n${sariXml(
      {
        PONumber: poNumber,
        OrderDate: payload.orderDate,
        ShipTo: {
          Name: payload.shipTo.name,
          Address1: payload.shipTo.address1,
          City: payload.shipTo.city,
          Province: payload.shipTo.province,
          PostalCode: payload.shipTo.postalCode,
        },
        Lines: {
          Line: payload.lines.map((l) => ({
            LineNo: l.lineNo,
            BuyerItemCode: l.buyerItemCode,
            Description: l.description,
            Qty: l.qty,
            UnitCost: money(l.unitCostMinor),
          })),
        },
      },
      '      ',
    )}\n    </sari:SubmitPurchaseOrder>`,
  );
  await db.transaction().execute(async (tx) => {
    await tx
      .insertInto('sim.orders')
      .values({
        account_id: account.id,
        external_id: poNumber,
        number: poNumber,
        status: 'open',
        payload: JSON.stringify(payload),
        created_at: now,
        updated_at: now,
      })
      .execute();
    if (account.webhook_url) {
      await enqueueWebhook(
        tx,
        {
          accountId: account.id,
          system: 'retailer',
          topic: 'PurchaseOrder',
          url: account.webhook_url,
          body,
          headers: {
            'content-type': 'text/xml; charset=utf-8',
            soapaction: `"${PO_ACTION}"`,
            ...simSignatureHeaders(account.credentials.webhookSecret!, body, now),
          },
        },
        now,
      );
    }
  });
  return { accountId: account.id, system: 'retailer', externalId: poNumber, number: poNumber };
}
