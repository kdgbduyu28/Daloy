import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { connectionById } from '../../src/connections/store.js';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { DEFAULT_XSLT } from '../../src/inbound/mapping.js';
import { appWithDb, sessionCookie } from '../helpers/app.js';
import { testConfig } from '../helpers/config.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { canonical, intake, pump } from '../helpers/flow.js';
import { startLive } from '../helpers/live.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let app: FastifyInstance;
let ids: SeedIds;
const as: Record<string, Record<string, string>> = {};
beforeAll(async () => {
  db = appDb();
  owner = ownerDb();
  app = await appWithDb(db);
});
beforeEach(async () => {
  ids = await resetAndSeed(owner, db);
  for (const [k, email] of Object.entries({ admin: 'admin@pantalan.test', engineer: 'engineer@pantalan.test', support: 'support@pantalan.test', kape: 'client@kapetayo.test', lakad: 'client@lakad.test' })) {
    as[k] = await sessionCookie(app, email);
  }
});
afterAll(async () => {
  await app.close();
  await db.destroy();
  await owner.destroy();
});

const sys = <T>(fn: Parameters<typeof withScope<T>>[2]) => withScope(db, { kind: 'system' }, fn);
const get = (url: string, who: string) => app.inject({ url, cookies: as[who] });
const send = (method: 'PUT' | 'POST' | 'DELETE', url: string, who: string, payload: object = {}) => app.inject({ method, url, cookies: as[who], payload });
const conn = (system: string, tenant: string | null) =>
  sys((tx) => {
    let q = tx.selectFrom('connections').select('id').where('system', '=', system as never);
    q = tenant ? q.where('tenant_id', '=', tenant) : q.where('tenant_id', 'is', null);
    return q.executeTakeFirstOrThrow();
  });

test('overview: staff see throughput, failure rate and health; clients are refused', async () => {
  await intake(db, ids.tenants['kape-tayo'], canonical());
  await pump(db);
  const r = await get('/api/overview', 'support');
  expect(r.statusCode).toBe(200);
  const o = r.json();
  expect(o.hours).toHaveLength(24);
  expect(o.hours.reduce((s: number, h: { received: number }) => s + h.received, 0)).toBe(1);
  expect(o.byStatus).toEqual({ shipped: 1 });
  expect(o.connections).toHaveLength(11);
  expect(o.queues).toBeNull();
  expect((await get('/api/overview', 'kape')).statusCode).toBe(403);
});

test('order detail: the client portal hides steps, messages and internal timeline entries', async () => {
  const { orderId } = await intake(db, ids.tenants['kape-tayo'], canonical());
  await pump(db);
  await sys((tx) =>
    tx.insertInto('message_events').values({ correlation_id: orderId, message_id: orderId, tenant_id: ids.tenants['kape-tayo'], type: 'wms.submit', event: 'consumed', queue: 'q', attempt: 1, detail: '{}' }).execute(),
  );
  const staff = (await get(`/api/orders/${orderId}`, 'support')).json();
  expect(staff.steps.length).toBeGreaterThan(0);
  expect(staff.messages).toHaveLength(1);
  expect(staff.run.state).toBe('completed');
  const client = (await get(`/api/orders/${orderId}`, 'kape')).json();
  expect(client).toMatchObject({ status: 'shipped', steps: [], messages: [], run: null });
  expect(client.timeline.every((t: { kind: string; detail?: unknown }) => t.detail === undefined && !['retry', 'compensated', 'manual_step'].includes(t.kind))).toBe(true);
  expect(client.timeline.map((t: { kind: string }) => t.kind)).toContain('shipped');
});

test('order list filters by brand and by order number', async () => {
  await intake(db, ids.tenants['kape-tayo'], canonical({ channelOrderNumber: '#5000777', channelOrderId: 'a' }));
  await intake(db, ids.tenants.lakad, canonical({ channelOrderNumber: '#9', channelOrderId: 'b', lines: [{ channelSku: 'LK-TOTE', qty: 1, unitPriceMinor: 1 }] }));
  expect((await get(`/api/orders?tenant=${ids.tenants.lakad}`, 'support')).json().items).toMatchObject([{ channelOrderNumber: '#9', tenantName: 'Lakad' }]);
  expect((await get('/api/orders?q=777', 'support')).json().items).toMatchObject([{ channelOrderNumber: '#5000777' }]);
  expect((await get('/api/orders?q=%25', 'support')).json().items).toEqual([]);
  // A client filtering for another brand gets nothing, not that brand's orders.
  expect((await get(`/api/orders?tenant=${ids.tenants.lakad}`, 'kape')).json().items).toEqual([]);
});

test('mappings: clients read their own, engineers change them (audited), support cannot', async () => {
  const kape = ids.tenants['kape-tayo'];
  const mine = (await get('/api/mappings', 'kape')).json().items;
  expect(mine.length).toBeGreaterThan(0);
  expect(mine.every((m: { tenantId: string }) => m.tenantId === kape)).toBe(true);
  const body = { tenantId: kape, channel: 'shopify', channelSku: 'KT-NEW', warehouseSku: 'KAPE-0003' };
  expect((await send('PUT', '/api/mappings', 'support', body)).statusCode).toBe(403);
  expect((await send('PUT', '/api/mappings', 'kape', body)).statusCode).toBe(403);
  expect((await send('PUT', '/api/mappings', 'engineer', body)).statusCode).toBe(200);
  expect((await get(`/api/mappings?tenant=${kape}`, 'engineer')).json().items).toContainEqual({ tenantId: kape, channel: 'shopify', channelSku: 'KT-NEW', warehouseSku: 'KAPE-0003' });
  const { warehouseSku: _w, ...key } = body;
  expect((await send('DELETE', '/api/mappings', 'engineer', key)).statusCode).toBe(204);
  expect((await send('DELETE', '/api/mappings', 'engineer', key)).statusCode).toBe(404);
  const audited = await sys((tx) => tx.selectFrom('audit_log').select('action').where('action', 'like', 'mapping.%').execute());
  expect(audited.map((a) => a.action)).toEqual(['mapping.saved', 'mapping.deleted']);
});

test('credentials are write-only: saved, never echoed, unknown fields refused, support refused', async () => {
  const { id } = await conn('wms', null);
  const r = await send('PUT', `/api/connections/${id}/secrets`, 'engineer', { secrets: { apiKey: 'new-key-value' } });
  expect(r.statusCode).toBe(200);
  expect(r.body).not.toContain('new-key-value');
  expect(r.json()).toEqual({ ok: true, updated: ['apiKey'] });
  const after = await sys((tx) => connectionById(tx, testConfig().secretsKey, id));
  expect(after!.secrets.apiKey).toBe('new-key-value');
  expect(after!.secrets.webhookSecret).toBeTruthy();
  expect((await send('PUT', `/api/connections/${id}/secrets`, 'engineer', { secrets: { password: 'x' } })).json()).toEqual({ error: 'unknown_fields', fields: ['password'] });
  expect((await send('PUT', `/api/connections/${id}/secrets`, 'support', { secrets: { apiKey: 'x' } })).statusCode).toBe(403);
  const list = await get('/api/connections', 'engineer');
  expect(list.body).not.toContain('new-key-value');
  expect(list.json().items.find((c: { id: string }) => c.id === id).secretFields).toEqual(['apiKey', 'webhookSecret']);
  const audit = await sys((tx) => tx.selectFrom('audit_log').select('detail').where('action', '=', 'connection.secrets_updated').executeTakeFirstOrThrow());
  expect(JSON.stringify(audit.detail)).not.toContain('new-key-value');
});

test('a broken XSLT is refused and the working one stays; a good one is saved; null resets', async () => {
  const { id } = await conn('retailer', ids.tenants['banig-home']);
  expect((await get(`/api/connections/${id}/xslt`, 'engineer')).json()).toEqual({ xslt: DEFAULT_XSLT, isDefault: true });
  const bad = await send('PUT', `/api/connections/${id}/xslt`, 'engineer', { xslt: '<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:template match="/"><nope/></xsl:template></xsl:stylesheet>' });
  expect(bad.statusCode).toBe(400);
  expect(bad.json().error).toBe('invalid_xslt');
  expect((await get(`/api/connections/${id}/xslt`, 'engineer')).json().isDefault).toBe(true);
  const custom = DEFAULT_XSLT.replace('<!-- Sari Retail', '<!-- custom. Sari Retail');
  const ok = await send('PUT', `/api/connections/${id}/xslt`, 'engineer', { xslt: custom });
  expect(ok.json()).toMatchObject({ ok: true, isDefault: false, preview: { channelOrderId: 'SRG-PO-SAMPLE' } });
  expect((await get(`/api/connections/${id}/xslt`, 'engineer')).json()).toEqual({ xslt: custom.trim(), isDefault: false });
  expect((await send('PUT', `/api/connections/${id}/xslt`, 'engineer', { xslt: null })).json().isDefault).toBe(true);
  const wms = await conn('wms', null);
  expect((await get(`/api/connections/${wms.id}/xslt`, 'engineer')).statusCode).toBe(404);
});

test('users: admin only, never a password hash; audit: engineers, not support', async () => {
  const r = await get('/api/users', 'admin');
  expect(r.json().items).toHaveLength(6);
  expect(r.body).not.toMatch(/password|argon/);
  expect((await get('/api/users', 'engineer')).statusCode).toBe(403);
  expect((await get('/api/audit', 'engineer')).json().items[0]).toHaveProperty('actor');
  expect((await get('/api/audit', 'support')).statusCode).toBe(403);
});

test('stock and tenants follow RLS: a client sees only its own brand', async () => {
  const stock = (await get('/api/inventory', 'lakad')).json().items;
  expect(stock.length).toBeGreaterThan(0);
  expect(stock.every((s: { tenantId: string; available: number }) => s.tenantId === ids.tenants.lakad && s.available >= 0)).toBe(true);
  expect((await get('/api/tenants', 'lakad')).json().items).toMatchObject([{ name: 'Lakad' }]);
  expect((await get('/api/tenants', 'support')).json().items).toHaveLength(3);
});

test('simulator accounts list carries no credentials', async () => {
  const r = await get('/api/sim/accounts', 'engineer');
  expect(r.json().items).toHaveLength(11);
  expect(r.body).not.toMatch(/accessToken|apiKey|password|secret/i);
});

test('the connection test button calls the partner and records health', async () => {
  const live = await startLive(db, owner);
  try {
    const cookies = await sessionCookie(live.app, 'engineer@pantalan.test');
    const { id } = await conn('wms', null);
    const r = await live.app.inject({ method: 'POST', url: `/api/connections/${id}/test`, cookies });
    expect(r.json()).toMatchObject({ ok: true });
    const row = await sys((tx) => tx.selectFrom('connections').select('last_success_at').where('id', '=', id).executeTakeFirstOrThrow());
    expect(row.last_success_at).not.toBeNull();
  } finally {
    await live.close();
  }
});
