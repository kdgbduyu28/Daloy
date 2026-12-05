import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { createPurchaseOrder } from '../../src/sim/retailer/store.js';
import { hmacHex } from '../../src/sim/signing.js';
import { parseSoap, sariXml, soapEnvelope } from '../../src/sim/xml.js';
import { appWithDb } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed } from '../helpers/db.js';
import { simAccount, webhooksFor } from '../helpers/sim.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let app: FastifyInstance;
let acc: Awaited<ReturnType<typeof simAccount>>;
beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  app = await appWithDb(db);
});
beforeEach(async () => {
  await resetAndSeed(owner, db);
  acc = await simAccount(db, 'retailer', 'banig-home');
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

const po = () => createPurchaseOrder(db, acc.id, [{ channelSku: 'BH-BASKET-SM', qty: 12 }, { channelSku: 'BH-RUNNER', qty: 6 }]);

function notice(poNumber: string, lines: { LineNo: number; QtyShipped: number }[]) {
  return soapEnvelope(
    `<sari:SubmitShipNotice>\n${sariXml({ PONumber: poNumber, ShipDate: '2026-12-05', Carrier: 'Bilis Express', TrackingNumber: 'BX0000000001', Lines: { Line: lines } })}\n</sari:SubmitShipNotice>`,
  );
}
function send(body: string, auth = `${acc.credentials.username}:${acc.credentials.password}`) {
  return app.inject({
    method: 'POST',
    url: '/sim/retailer/soap',
    headers: { 'content-type': 'text/xml; charset=utf-8', soapaction: '"urn:sari:SubmitShipNotice"', authorization: `Basic ${Buffer.from(auth).toString('base64')}` },
    payload: body,
  });
}
const faultOf = (xml: string) => (parseSoap(xml)?.Fault as { faultcode: string; faultstring: string } | undefined) ?? null;

test('createPurchaseOrder enqueues a signed SOAP envelope carrying the PO lines', async () => {
  const ref = await po();
  const [w] = await webhooksFor(db, 'PurchaseOrder');
  expect(w!.headers.soapaction).toBe('"urn:sari:SubmitPurchaseOrder"');
  expect(w!.headers['x-sim-signature']).toBe(hmacHex(acc.credentials.webhookSecret!, `${w!.headers['x-sim-timestamp']}.${w!.body}`));
  const body = parseSoap(w!.body)!.SubmitPurchaseOrder as { PONumber: string; Lines: { Line: { BuyerItemCode: string; Qty: string; UnitCost: string }[] } };
  expect(body.PONumber).toBe(ref.externalId);
  expect(body.Lines.Line).toEqual([
    expect.objectContaining({ BuyerItemCode: 'BH-BASKET-SM', Qty: '12', UnitCost: '336.00' }),
    expect.objectContaining({ BuyerItemCode: 'BH-RUNNER', Qty: '6' }),
  ]);
});

test('a ship notice with good auth is accepted and recorded', async () => {
  const ref = await po();
  const r = await send(notice(ref.externalId, [{ LineNo: 1, QtyShipped: 12 }, { LineNo: 2, QtyShipped: 6 }]));
  expect(r.statusCode).toBe(200);
  expect((parseSoap(r.body)!.SubmitShipNoticeResponse as { Accepted: string }).Accepted).toBe('true');
  const row = await db.selectFrom('sim.orders').select('status').where('external_id', '=', ref.externalId).executeTakeFirstOrThrow();
  expect(row.status).toBe('shipped');
});

test('bad auth → soap:Client fault', async () => {
  const ref = await po();
  const r = await send(notice(ref.externalId, [{ LineNo: 1, QtyShipped: 1 }]), `${acc.credentials.username}:wrong`);
  expect(r.statusCode).toBe(500);
  expect(faultOf(r.body)).toEqual({ faultcode: 'soap:Client', faultstring: 'Authentication failed' });
});

test('a body that is not XML → soap:Client Malformed XML', async () => {
  const r = await send('{"not": "xml"}');
  expect(r.statusCode).toBe(500);
  expect(faultOf(r.body)?.faultstring).toBe('Malformed XML');
});

test('QtyShipped above the ordered quantity → fault, and nothing is recorded', async () => {
  const ref = await po();
  const r = await send(notice(ref.externalId, [{ LineNo: 2, QtyShipped: 7 }]));
  expect(faultOf(r.body)?.faultstring).toMatch(/QtyShipped exceeds ordered quantity/);
  const row = await db.selectFrom('sim.orders').select('status').where('external_id', '=', ref.externalId).executeTakeFirstOrThrow();
  expect(row.status).toBe('open');
});

test('an unknown PONumber → fault', async () => {
  const r = await send(notice('SRG-PO-999999', [{ LineNo: 1, QtyShipped: 1 }]));
  expect(faultOf(r.body)?.faultstring).toBe('Unknown PONumber SRG-PO-999999');
});

test('a document with a DTD is refused (no entity expansion)', async () => {
  const ref = await po();
  const xml = notice(ref.externalId, [{ LineNo: 1, QtyShipped: 1 }]).replace('<?xml version="1.0" encoding="utf-8"?>', '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]>');
  const r = await send(xml);
  expect(faultOf(r.body)?.faultstring).toBe('DTDs are not allowed');
});
