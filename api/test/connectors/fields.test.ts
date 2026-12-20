import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { ShopifyGqlOrder } from '../../src/connectors/shopify.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { checkRules, savedRules, type FieldRules } from '../../src/inbound/fields.js';
import { fromShopifyGql, fromShopifyRest, sampleOrder, type ShopifyRestOrder } from '../../src/inbound/mapping.js';
import { processInbound } from '../../src/inbound/process.js';
import { newEnvelope } from '../../src/messaging/envelope.js';
import { appWithDb, sessionCookie } from '../helpers/app.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { names } from '../helpers/flow.js';

const RULES: FieldRules = {
  'shipTo.line1': { from: ['address1', 'address2'], separator: ', ' },
  'line.title': { from: ['title', 'variantTitle'], separator: ' - ' },
};
const rest: ShopifyRestOrder = {
  id: 9, admin_graphql_api_id: 'gid://shopify/Order/9', name: '#9', created_at: '2026-12-05T09:00:00+08:00', cancelled_at: null, note: 'gate code 4',
  line_items: [{ id: 1, sku: 'KT-ARABICA-250', title: 'Arabica', variant_title: '250 g', quantity: 1, price: '450.00' }, { id: 2, sku: 'X', title: 'Plain', variant_title: null, quantity: 1, price: '1.00' }],
  shipping_address: { first_name: 'Ana', last_name: 'Cruz', address1: '1 Rizal St', address2: 'Brgy. Uno', city: 'Pasig', province: 'Metro Manila', zip: '1600' },
};
const gql: ShopifyGqlOrder = {
  id: rest.admin_graphql_api_id, name: '#9', createdAt: rest.created_at, updatedAt: rest.created_at, cancelledAt: null, note: rest.note,
  shippingAddress: { name: 'Ana Cruz', firstName: 'Ana', lastName: 'Cruz', address1: '1 Rizal St', address2: 'Brgy. Uno', city: 'Pasig', province: 'Metro Manila', zip: '1600', countryCodeV2: 'PH' },
  lineItems: { nodes: rest.line_items.map((l) => ({ id: `gid://shopify/LineItem/${l.id}`, sku: l.sku, title: l.title!, variantTitle: l.variant_title, quantity: l.quantity, originalUnitPriceSet: { shopMoney: { amount: l.price } } })) },
};

test('rules join fields, leave the rest alone, and fall back when a source is blank', () => {
  const plain = fromShopifyRest(rest);
  const o = fromShopifyRest(rest, RULES);
  expect(o.shipTo).toEqual({ ...plain.shipTo, line1: '1 Rizal St, Brgy. Uno' });
  expect(o.lines.map((l) => l.title)).toEqual(['Arabica - 250 g', 'Plain']);
  expect(fromShopifyRest(rest, { 'shipTo.line1': { from: ['company'], separator: ' ' } }).shipTo.line1).toBe('1 Rizal St');
});

test('a webhook and the backup poll give the same order under the same rules', () => {
  expect(fromShopifyGql(gql, RULES)).toEqual(fromShopifyRest(rest, RULES));
  expect(fromShopifyGql(gql, { 'customer.name': { from: ['lastName', 'firstName'], separator: ', ' } }).customer.name).toBe('Cruz, Ana');
});

test('long values are cut to fit', () => {
  const long = { ...rest, note: 'x'.repeat(900) };
  expect(fromShopifyRest(long, { 'shipTo.postalCode': { from: ['note'], separator: ' ' } }).shipTo.postalCode).toHaveLength(20);
});

test.each([
  [{ 'shipTo.country': { from: ['city'], separator: ' ' } }, /unknown field/],
  [{ __proto__x: { from: ['city'], separator: ' ' } }, /unknown field/],
  [{ 'shipTo.city': { from: [], separator: ' ' } }, /1 to 3/],
  [{ 'shipTo.city': { from: ['constructor'], separator: ' ' } }, /cannot come from/],
  [{ 'shipTo.city': { from: ['title'], separator: ' ' } }, /cannot come from/], // an item field
  [{ 'shipTo.city': { from: ['city'], separator: '<br>' } }, /separator/],
  [{ 'shipTo.city': null }, /1 to 3/],
])('bad rules are refused: %j', (raw, why) => {
  const r = checkRules('shopify', raw);
  expect(r.ok ? '' : r.message).toMatch(why);
});

test('unreadable saved rules stop the order with a reason', () => {
  expect(() => savedRules('shopify', { fieldRules: '{' })).toThrow(/field mapping is not valid/);
  expect(sampleOrder('palengke', { 'shipTo.line1': { from: ['fullAddress'], separator: ' ' } }).shipTo.line1).toContain('Barangay Malaya');
});

describe('with a database', () => {
  let db: Kysely<DB>;
  let owner: Kysely<DB>;
  let app: FastifyInstance;
  let ids: SeedIds;
  const sys = { kind: 'system' } as const;
  const conn = (system: 'shopify' | 'retailer') =>
    withScope(db, sys, (tx) => tx.selectFrom('connections').select(['id', 'config']).where('system', '=', system).where('tenant_id', '=', ids.tenants['kape-tayo']).executeTakeFirstOrThrow());
  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    app = await appWithDb(db);
  });
  beforeEach(async () => {
    ids = await resetAndSeed(owner, db);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
    await owner.destroy();
  });
  const call = async (method: 'GET' | 'PUT' | 'POST', url: string, payload?: object, who = 'engineer@pantalan.test') =>
    app.inject({ method, url, payload, cookies: await sessionCookie(app, who) });

  test('saved rules change the next order; preview saves nothing; clearing goes back to default', async () => {
    const c = await conn('shopify');
    const url = `/api/connections/${c.id}/fields`;
    expect((await call('POST', `${url}/preview`, { rules: RULES })).json().preview.shipTo.line1).toBe('12 Mabini St., Barangay Malaya');
    expect((await call('GET', url)).json().rules).toEqual({});
    expect((await call('PUT', url, { rules: RULES })).statusCode).toBe(200);
    expect((await call('GET', url)).json()).toMatchObject({ rules: RULES, preview: { shipTo: { line1: '12 Mabini St., Barangay Malaya' } } });

    const inboundId = await withScope(db, sys, async (tx) => {
      const m = await tx
        .insertInto('inbound_messages')
        .values({ connection_id: c.id, tenant_id: ids.tenants['kape-tayo'], system: 'shopify', topic: 'orders/create', provider_id: 'p1', headers: '{}', body: JSON.stringify(rest) })
        .returning('id')
        .executeTakeFirstOrThrow();
      await processInbound(tx, { names }, newEnvelope('partner.webhook', { inboundId: m.id }));
      return m.id;
    });
    expect(inboundId).toBeGreaterThan(0);
    const o = await withScope(db, sys, (tx) => tx.selectFrom('orders').select('ship_to').executeTakeFirstOrThrow());
    expect(o.ship_to).toMatchObject({ line1: '1 Rizal St, Brgy. Uno' });

    expect((await call('PUT', url, { rules: {} })).statusCode).toBe(200);
    expect((await conn('shopify')).config).toEqual(c.config); // the shop's other settings survive
  });

  test('engineers only, and only for shops that have fields', async () => {
    const url = `/api/connections/${(await conn('shopify')).id}/fields`;
    expect((await call('PUT', url, { rules: RULES }, 'support@pantalan.test')).statusCode).toBe(403);
    expect((await call('PUT', url, { rules: { 'shipTo.city': { from: ['nope'], separator: ' ' } } })).json()).toMatchObject({ error: 'invalid_rules' });
    expect((await call('GET', `/api/connections/${(await conn('retailer')).id}/fields`)).statusCode).toBe(404);
  });
});
