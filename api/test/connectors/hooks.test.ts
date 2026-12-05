import { createHmac } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { appDb, ownerDb } from '../helpers/db.js';
import { drain, startLive, type Live } from '../helpers/live.js';
import { simAccount } from '../helpers/sim.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let live: Live;
beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
beforeEach(async () => {
  live = await startLive(db, owner);
});
afterEach(async () => {
  await live.close();
});
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

const hex = (k: string, d: string) => createHmac('sha256', k).update(d).digest('hex');
const sys = <T>(fn: Parameters<typeof withScope<T>>[2]) => withScope(db, { kind: 'system' }, fn);

async function postSim(system: 'wms' | 'carrier' | 'retailer', tenant: string | null, body: string, opts: { ts?: number; secret?: string; headers?: Record<string, string> } = {}) {
  const a = await simAccount(db, system, tenant);
  const ts = opts.ts ?? Math.floor(live.now.getTime() / 1000);
  return live.app.inject({
    method: 'POST',
    url: `/hooks/${system}/${a.id}`,
    headers: { 'content-type': system === 'retailer' ? 'text/xml' : 'application/json', 'x-sim-timestamp': String(ts), 'x-sim-signature': hex(opts.secret ?? a.credentials.webhookSecret!, `${ts}.${body}`), ...opts.headers },
    payload: body,
  });
}

test('a bad signature, a stale timestamp and an unknown connection are refused', async () => {
  const body = JSON.stringify({ event: 'order.packed', externalRef: 'x' });
  expect((await postSim('wms', null, body, { secret: 'wrong' })).statusCode).toBe(401);
  expect((await postSim('wms', null, body, { ts: Math.floor(live.now.getTime() / 1000) - 600 })).statusCode).toBe(401);
  const r = await live.app.inject({ method: 'POST', url: '/hooks/wms/00000000-0000-4000-8000-000000000000', payload: body, headers: { 'content-type': 'application/json' } });
  expect(r.statusCode).toBe(404);
  expect(await sys((tx) => tx.selectFrom('inbound_messages').select('id').execute())).toEqual([]);
});

test('the same delivery twice is stored and processed once', async () => {
  const body = JSON.stringify({ event: 'order.packed', orderId: 'w', externalRef: 'not-ours', at: 'x' });
  expect((await postSim('wms', null, body)).json()).toEqual({ ok: true, duplicate: false });
  expect((await postSim('wms', null, body)).json()).toEqual({ ok: true, duplicate: true });
  await drain(live);
  const rows = await sys((tx) => tx.selectFrom('inbound_messages').select(['outcome', 'processed_at']).execute());
  expect(rows).toHaveLength(1);
  expect(rows[0]!.outcome).toMatch(/no Daloy order/);
});

test('a Sari purchase order goes through the XSLT into a canonical order with PO line numbers', async () => {
  const po = `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sari="urn:sari:b2b:v1"><soap:Body>
<sari:SubmitPurchaseOrder><sari:PONumber>SRG-PO-9</sari:PONumber><sari:OrderDate>2026-12-05</sari:OrderDate>
<sari:ShipTo><sari:Name>Sari DC</sari:Name><sari:Address1>1 Warehouse Rd</sari:Address1><sari:City>Pasig</sari:City><sari:Province>Metro Manila</sari:Province><sari:PostalCode>1600</sari:PostalCode></sari:ShipTo>
<sari:Lines><sari:Line><sari:LineNo>3</sari:LineNo><sari:BuyerItemCode>BH-BASKET-SM</sari:BuyerItemCode><sari:Description>Basket</sari:Description><sari:Qty>12</sari:Qty><sari:UnitCost>336.00</sari:UnitCost></sari:Line></sari:Lines>
</sari:SubmitPurchaseOrder></soap:Body></soap:Envelope>`;
  const r = await postSim('retailer', 'banig-home', po, { headers: { soapaction: '"urn:sari:SubmitPurchaseOrder"' } });
  expect(r.statusCode).toBe(200);
  expect(r.body).toContain('<sari:Accepted>true</sari:Accepted>');
  await drain(live);
  const o = await sys((tx) => tx.selectFrom('orders').selectAll().executeTakeFirstOrThrow());
  expect(o).toMatchObject({ channel: 'retailer', channel_order_id: 'SRG-PO-9', tenant_id: live.ids.tenants['banig-home'] });
  expect(o.lines).toEqual([{ channelSku: 'BH-BASKET-SM', lineRef: '3', title: 'Basket', qty: 12, unitPriceMinor: 33600 }]);
});

test('a purchase order with a DTD is refused (parked), not expanded', async () => {
  const po = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body/></soap:Envelope>`;
  await postSim('retailer', 'banig-home', po, { headers: { soapaction: '"urn:sari:SubmitPurchaseOrder"' } });
  await drain(live);
  expect(live.failures.map((f) => f.error.message)).toEqual([expect.stringMatching(/DTD/)]);
  expect(live.failures[0]!.error.name).toBe('PermanentError');
});

test('a Shopify cancel that arrives before the create: recorded as cancelled, and the late create ships nothing', async () => {
  const a = await simAccount(db, 'shopify', 'kape-tayo');
  const order = { id: 1, admin_graphql_api_id: 'gid://shopify/Order/1', name: '#1', created_at: new Date().toISOString(), cancelled_at: null as string | null, line_items: [{ id: 1, sku: 'KT-ARABICA-250', quantity: 1, price: '450.00' }], shipping_address: { first_name: 'A', last_name: 'B', address1: '12 Mabini St.', city: 'Quezon City', province: 'Metro Manila', zip: '1100' } };
  const send = (topic: string, body: string, id: string) =>
    live.app.inject({
      method: 'POST',
      url: `/hooks/shopify/${a.id}`,
      headers: { 'content-type': 'application/json', 'x-shopify-topic': topic, 'x-shopify-webhook-id': id, 'x-shopify-hmac-sha256': createHmac('sha256', a.credentials.webhookSecret!).update(body).digest('base64') },
      payload: body,
    });
  expect((await send('orders/cancelled', JSON.stringify({ ...order, cancelled_at: new Date().toISOString() }), 'w-2')).statusCode).toBe(200);
  await drain(live);
  expect((await send('orders/create', JSON.stringify(order), 'w-1')).statusCode).toBe(200);
  await drain(live);
  const rows = await sys((tx) => tx.selectFrom('orders').select(['status']).execute());
  expect(rows).toEqual([{ status: 'cancelled' }]);
  expect(live.commands).not.toContain('wms.submit');
  const reserved = await sys((tx) => tx.selectFrom('inventory_reservations').select('id').execute());
  expect(reserved).toEqual([]);
});
